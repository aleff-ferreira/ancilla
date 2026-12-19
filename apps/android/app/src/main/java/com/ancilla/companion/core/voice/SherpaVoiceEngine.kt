package com.ancilla.companion.core.voice

import android.content.Context
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.models.ModelStorage
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.GenerationConfig
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizer
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.sqrt

class SherpaVoiceEngine(
    context: Context,
    private val modelStorage: ModelStorage,
    val voiceMetrics: AncillaVoiceMetrics,
    private val onBargeInCancelInference: () -> Boolean = { false },
) : VoiceEngine {

    private enum class CaptureMode {
        NONE,
        OFFLINE_HANDS_FREE,
        OFFLINE_PTT,
        CONNECTED_WS,
    }

    private data class AbortResult(
        val playedSamples: Long,
        val heardText: String,
    )

    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val micDelegate = AndroidMicAudioSource(appContext)
    val audioSource = InjectableAudioSource(micDelegate)
    var player = PcmAudioPlayer()
        internal set
    internal val fallbackTts = TextFallbackVoiceEngine(appContext)

    private val _state = MutableStateFlow(VoiceEngineState.IDLE)
    override val state: StateFlow<VoiceEngineState> = _state.asStateFlow()

    private val _metrics = MutableStateFlow(VoiceLatencyMetrics())
    override val metrics: StateFlow<VoiceLatencyMetrics> = _metrics.asStateFlow()

    private val _events = Channel<VoiceEngineEvent>(capacity = Channel.BUFFERED)
    override val events: Flow<VoiceEngineEvent> = _events.receiveAsFlow()

    private val ringBuffer = PreSpeechRingBuffer(capacitySamples = 48_000)
    private val spokenLedger = SpokenLedger()
    private val turnTakerLock = Any()
    private var turnTaker = TurnTaker(TurnConfig(postAgentGraceMs = 80L))

    private val modelLock = Any()
    private val asrLock = Any()
    private val ttsLock = Any()

    @Volatile
    private var vad: Vad? = null

    @Volatile
    private var recognizer: OnlineRecognizer? = null

    @Volatile
    private var loadedAsrId: String? = null

    @Volatile
    private var activeStream: OnlineStream? = null

    @Volatile
    private var overlapStream: OnlineStream? = null

    @Volatile
    private var activeStreamFedSamples: Long = 0L

    @Volatile
    private var overlapStreamFedSamples: Long = 0L

    @Volatile
    private var offlineTts: OfflineTts? = null

    @Volatile
    private var loadedTtsDir: String? = null

    @Volatile
    private var captureMode = CaptureMode.NONE

    @Volatile
    private var muted = false

    @Volatile
    private var pttDown = false

    @Volatile
    private var frameClockMs = 0L

    @Volatile
    private var lastPartialText = ""

    @Volatile
    private var activeUtteranceId: String? = null

    @Volatile
    private var activeFullText: String = ""

    @Volatile
    private var activeSpeechJob: Job? = null

    private val ttsAborted = AtomicBoolean(false)
    private val firstAudioEmitted = AtomicBoolean(false)
    private val currentGeneration = AtomicLong(0L)

    @Volatile
    private var connectedAudioCallback: ((ShortArray) -> Unit)? = null

    @Volatile
    private var connectedBargeInCallback: ((Long) -> Unit)? = null

    private val connectedPlaybackLock = Any()

    @Volatile
    private var connectedSampleRate: Int = 24_000

    @Volatile
    private var connectedSpeaking: Boolean = false

    @Volatile
    private var connectedUtteranceGeneration: Long = 0L

    @Volatile
    private var connectedFirstAudioEmitted = false

    @Volatile
    var preSpeechRetainedMs: Long = 0L
        private set

    @Volatile
    var lastStopFlushMs: Long = -1L
        private set

    @Volatile
    var lastBargeInCancelledLlm: Boolean = false
        private set

    val isAudioRecordRecording: Boolean
        get() = audioSource.isRecording

    val isAecAvailable: Boolean
        get() = audioSource.isAecAvailable

    val isAecActive: Boolean
        get() = audioSource.isAecActive

    override val isOfflineSpeechReady: Boolean
        get() = modelStorage.isSpeechPackReady()

    val isOfflineTtsReady: Boolean
        get() = modelStorage.resolveSupertonicDir() != null

    init {
        player.setSpectrumListener { rms, bands ->
            if (_state.value == VoiceEngineState.SPEAKING && captureMode != CaptureMode.CONNECTED_WS) {
                _events.trySend(
                    VoiceEngineEvent.SpeechLevel(
                        rms = rms,
                        speaking = rms > 0.003f,
                        bands = bands,
                    ),
                )
            }
        }
        scope.launch {
            fallbackTts.events.collect { ev ->
                when (ev) {
                    is VoiceEngineEvent.SpeakStarted -> {
                        synchronized(turnTakerLock) {
                            turnTaker.setAgent(frameClockMs, AgentActivity.SPEAKING)
                        }
                        val eos = _metrics.value.endOfSpeechAtMs
                        val latency = eos?.let { ev.firstAudioAtMs - it }
                        _metrics.value = _metrics.value.copy(
                            firstReplyAudioAtMs = ev.firstAudioAtMs,
                            endOfSpeechToFirstAudioMs = latency,
                        )
                        voiceMetrics.markFirstAudio(VoiceLatencyMode.OFFLINE, ev.firstAudioAtMs)
                        _state.value = VoiceEngineState.SPEAKING
                        _events.trySend(ev)
                    }
                    is VoiceEngineEvent.SpeakFinished -> {
                        if (activeUtteranceId == ev.utteranceId) {
                            activeUtteranceId = null
                        }
                        synchronized(turnTakerLock) {
                            turnTaker.setAgent(frameClockMs, AgentActivity.IDLE)
                        }
                        if (captureMode == CaptureMode.OFFLINE_HANDS_FREE) {
                            _state.value = VoiceEngineState.LISTENING
                        } else {
                            _state.value = VoiceEngineState.IDLE
                        }
                        _events.trySend(ev)
                    }
                    else -> _events.trySend(ev)
                }
            }
        }
        scope.launch {
            refreshDiagnosticsLabels()
        }
    }

    fun refreshDiagnosticsLabels() {
        val summary = modelStorage.summary()
        val asrSpec = modelStorage.resolveActiveAsr()?.spec
        val asrLabel = asrSpec?.label ?: "Not provisioned"
        val ttsLabel = if (summary.hasTts) ModelManifest.SUPERTONIC_TTS.label else "System TTS fallback"
        val llmLabel = modelStorage.resolveActiveLlm()?.spec?.label ?: "Continuity Recall"
        voiceMetrics.updateCapabilities(
            aecEnabled = audioSource.echoCancelled,
            asrLabel = asrLabel,
            ttsLabel = ttsLabel,
            llmLabel = llmLabel,
        )
    }

    fun reloadModelsIfNeeded() {
        synchronized(modelLock) {
            val activeAsr = modelStorage.resolveActiveAsr()?.spec?.id
            if (activeAsr != loadedAsrId) {
                releaseAsrLocked()
            }
            val ttsDir = modelStorage.resolveSupertonicDir()?.absolutePath
            if (ttsDir != loadedTtsDir) {
                releaseTtsLocked()
            }
        }
        refreshDiagnosticsLabels()
    }

    fun markUserSpeechEnd(nowMs: Long = System.currentTimeMillis()) {
        _metrics.value = _metrics.value.copy(
            endOfSpeechAtMs = nowMs,
            firstReplyAudioAtMs = null,
            endOfSpeechToFirstAudioMs = null,
        )
    }

    override fun startHandsFree() {
        reloadModelsIfNeeded()
        val loaded = ensureSpeechRecognitionModels()
        if (!loaded) {
            _state.value = VoiceEngineState.IDLE
            _events.trySend(
                VoiceEngineEvent.Error(
                    "Download Silero VAD and Streaming EN ASR models in Settings to enable offline hands-free voice.",
                ),
            )
            return
        }
        ringBuffer.clear()
        frameClockMs = 0L
        preSpeechRetainedMs = 0L
        lastStopFlushMs = -1L
        lastBargeInCancelledLlm = false
        vad?.reset()
        synchronized(turnTakerLock) {
            val grace = if (audioSource.echoCancelled) 80L else 220L
            turnTaker = TurnTaker(TurnConfig(postAgentGraceMs = grace))
            turnTaker.setAgent(frameClockMs, AgentActivity.IDLE)
        }
        captureMode = CaptureMode.OFFLINE_HANDS_FREE
        _state.value = VoiceEngineState.LISTENING
        startAudioCapture()
    }

    override fun stopListening() {
        captureMode = CaptureMode.NONE
        pttDown = false
        audioSource.stop()
        abortPlaybackAndSynthesis(emitBargeIn = false, recordInterruptionMetrics = false)
        releaseActiveStreams()
        synchronized(turnTakerLock) {
            turnTaker.reset()
        }
        _state.value = VoiceEngineState.IDLE
    }

    override fun setPushToTalk(down: Boolean) {
        pttDown = down
        if (captureMode == CaptureMode.CONNECTED_WS) {
            return
        }
        if (down) {
            reloadModelsIfNeeded()
            if (!ensureSpeechRecognitionModels()) {
                _events.trySend(
                    VoiceEngineEvent.Error("Offline VAD/ASR models are not provisioned yet."),
                )
                return
            }
            if (_state.value == VoiceEngineState.SPEAKING) {
                interrupt()
            }
            captureMode = CaptureMode.OFFLINE_PTT
            synchronized(asrLock) {
                activeStream?.release()
                val rec = recognizer
                activeStream = rec?.createStream()
                if (activeStream != null) {
                    val pre = ringBuffer.readLastMs(1200)
                    preSpeechRetainedMs = (pre.size.toLong() * 1000L) / 16_000L
                    if (pre.size < 4_800) {
                        activeStream?.acceptWaveform(FloatArray(4_800 - pre.size), 16_000)
                    }
                    if (pre.isNotEmpty()) {
                        activeStream?.acceptWaveform(toFloatArray(pre), 16_000)
                    }
                    activeStreamFedSamples = ringBuffer.totalSamplesWritten()
                }
            }
            lastPartialText = ""
            _state.value = VoiceEngineState.LISTENING
            startAudioCapture()
        } else if (captureMode == CaptureMode.OFFLINE_PTT) {
            val finalText = finishActiveStreamText()
            captureMode = CaptureMode.NONE
            audioSource.stop()
            _events.trySend(
                VoiceEngineEvent.SpeechLevel(
                    rms = 0f,
                    speaking = false,
                    bands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT),
                ),
            )
            if (finalText.isNotBlank()) {
                val eosMs = System.currentTimeMillis()
                markUserSpeechEnd(eosMs)
                voiceMetrics.markEndOfSpeech(VoiceLatencyMode.OFFLINE, eosMs)
                _state.value = VoiceEngineState.PROCESSING
                _events.trySend(VoiceEngineEvent.FinalTranscript(finalText, eosMs))
            } else {
                _state.value = VoiceEngineState.IDLE
            }
        }
    }

    override fun setMuted(muted: Boolean) {
        this.muted = muted
        fallbackTts.setMuted(muted)
        if (muted) {
            _events.trySend(
                VoiceEngineEvent.SpeechLevel(
                    rms = 0f,
                    speaking = false,
                    bands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT),
                ),
            )
        }
    }

    override fun speak(utteranceId: String, text: String) {
        val clean = SpeechChunker.stripThinkTags(text).trim()
        if (clean.isEmpty()) return
        val lang = VoiceText.guessLanguage(clean).let { if (it == "unknown") "en" else it }
        val chunker = SpeechChunker(lang = { lang })
        val chunks = (chunker.push(clean) + chunker.flush()).filter { it.isNotBlank() }
        if (chunks.isEmpty()) return

        val ch = Channel<String>(capacity = Channel.UNLIMITED)
        for (c in chunks) ch.trySend(c)
        ch.close()
        playSentenceChannel(utteranceId, ch, fullTextHint = clean)
    }

    fun startStreamingSpeech(utteranceId: String, sentenceChannel: ReceiveChannel<String>): Job {
        return playSentenceChannel(utteranceId, sentenceChannel, fullTextHint = "")
    }

    private fun playSentenceChannel(
        utteranceId: String,
        sentenceChannel: ReceiveChannel<String>,
        fullTextHint: String,
    ): Job {
        abortPlaybackAndSynthesis(emitBargeIn = false, recordInterruptionMetrics = false)

        val ttsEngine = ensureTtsModel()
        if (ttsEngine == null) {
            val genId = currentGeneration.incrementAndGet()
            ttsAborted.set(false)
            val job = scope.launch {
                val buf = StringBuilder(fullTextHint)
                if (buf.isEmpty()) {
                    for (seg in sentenceChannel) {
                        currentCoroutineContext().ensureActive()
                        if (ttsAborted.get() || currentGeneration.get() != genId) return@launch
                        if (buf.isNotEmpty()) buf.append(' ')
                        buf.append(seg)
                    }
                }
                currentCoroutineContext().ensureActive()
                if (ttsAborted.get() || currentGeneration.get() != genId) return@launch
                val textToSpeak = buf.toString().trim()
                if (textToSpeak.isNotEmpty() && !muted) {
                    activeUtteranceId = utteranceId
                    activeFullText = textToSpeak
                    synchronized(turnTakerLock) {
                        turnTaker.setAgent(frameClockMs, AgentActivity.SPEAKING)
                    }
                    fallbackTts.markUserSpeechEnd(_metrics.value.endOfSpeechAtMs ?: System.currentTimeMillis())
                    fallbackTts.speak(utteranceId, textToSpeak)
                } else if (!ttsAborted.get() && currentGeneration.get() == genId) {
                    if (muted && textToSpeak.isNotEmpty()) {
                        firstAudioEmitted.set(false)
                        emitFirstAudioIfNeeded(utteranceId, textToSpeak)
                    }
                    activeUtteranceId = null
                    synchronized(turnTakerLock) {
                        turnTaker.setAgent(frameClockMs, AgentActivity.IDLE)
                    }
                    _state.value = if (captureMode == CaptureMode.OFFLINE_HANDS_FREE) {
                        VoiceEngineState.LISTENING
                    } else {
                        VoiceEngineState.IDLE
                    }
                    _events.trySend(VoiceEngineEvent.SpeakFinished(utteranceId, textToSpeak))
                }
            }
            activeSpeechJob = job
            return job
        }

        val genId = player.beginUtterance()
        currentGeneration.set(genId)
        ttsAborted.set(false)
        firstAudioEmitted.set(false)
        spokenLedger.clear()
        activeUtteranceId = utteranceId
        activeFullText = fullTextHint

        val job = scope.launch {
            val spokenTexts = StringBuilder()
            var isFirstChunk = true
            var speakingStarted = false
            try {
                synchronized(turnTakerLock) {
                    turnTaker.setAgent(frameClockMs, AgentActivity.THINKING)
                }
                if (_state.value != VoiceEngineState.PROCESSING) {
                    _state.value = VoiceEngineState.PROCESSING
                }

                val ttsSampleRate = try {
                    ttsEngine.sampleRate().takeIf { it > 0 } ?: 44_100
                } catch (_: Throwable) {
                    44_100
                }

                for (rawSentence in sentenceChannel) {
                    if (ttsAborted.get() || currentGeneration.get() != genId) break
                    val sentence = SpeechChunker.stripThinkTags(rawSentence).trim()
                    if (sentence.isEmpty()) continue
                    if (!speakingStarted) {
                        speakingStarted = true
                        synchronized(turnTakerLock) {
                            turnTaker.setAgent(frameClockMs, AgentActivity.SPEAKING)
                        }
                        _state.value = VoiceEngineState.SPEAKING
                    }
                    if (spokenTexts.isNotEmpty()) spokenTexts.append(' ')
                    spokenTexts.append(sentence)
                    activeFullText = spokenTexts.toString()

                    if (muted) {
                        emitFirstAudioIfNeeded(utteranceId, activeFullText)
                        continue
                    }

                    val steps = if (isFirstChunk) 3 else 4
                    isFirstChunk = false
                    var streamedFromCallback = 0L
                    val estimatedSamples = ((sentence.length.toDouble() / 14.0).coerceAtLeast(0.6) * ttsSampleRate).toLong()
                    val pendingSegIndex = spokenLedger.beginPending(sentence, estimatedSamples)
                    val cfg = GenerationConfig(
                        silenceScale = 0.2f,
                        speed = 1.0f,
                        sid = 0,
                        numSteps = steps,
                        extra = mapOf("lang" to "en"),
                    )

                    val generated = synchronized(ttsLock) {
                        if (ttsAborted.get() || currentGeneration.get() != genId) {
                            null
                        } else {
                            ttsEngine.generateWithConfigAndCallback(
                                sentence,
                                cfg,
                                object : Function1<FloatArray, Int> {
                                    override fun invoke(floatSamples: FloatArray): Int {
                                        return if (ttsAborted.get() || currentGeneration.get() != genId) {
                                            0
                                        } else {
                                            if (floatSamples.isNotEmpty()) {
                                                streamedFromCallback += floatSamples.size.toLong()
                                                if (streamedFromCallback > estimatedSamples) {
                                                    spokenLedger.finalizePending(pendingSegIndex, streamedFromCallback)
                                                }
                                                player.playFloatChunk(genId, floatSamples, ttsSampleRate) {
                                                    emitFirstAudioIfNeeded(utteranceId, activeFullText)
                                                }
                                            }
                                            1
                                        }
                                    }
                                },
                            )
                        }
                    }

                    if (ttsAborted.get() || currentGeneration.get() != genId) {
                        val streamedOrZero = streamedFromCallback.coerceAtLeast(0L)
                        spokenLedger.finalizePending(pendingSegIndex, streamedOrZero)
                        break
                    }

                    val totalSamples = if (streamedFromCallback > 0L) {
                        streamedFromCallback
                    } else {
                        val fallbackSamples = generated?.samples ?: FloatArray(0)
                        if (fallbackSamples.isNotEmpty()) {
                            spokenLedger.finalizePending(pendingSegIndex, fallbackSamples.size.toLong())
                            player.playFloatChunk(genId, fallbackSamples, ttsSampleRate) {
                                emitFirstAudioIfNeeded(utteranceId, activeFullText)
                            }
                        }
                        fallbackSamples.size.toLong()
                    }
                    spokenLedger.finalizePending(pendingSegIndex, totalSamples)
                }

                if (!ttsAborted.get() && currentGeneration.get() == genId) {
                    if (!muted) {
                        player.drainAndWait(genId)
                    }
                    if (!ttsAborted.get() && currentGeneration.get() == genId) {
                        val finishedText = activeFullText.ifBlank { spokenLedger.text }
                        activeUtteranceId = null
                        synchronized(turnTakerLock) {
                            turnTaker.setAgent(frameClockMs, AgentActivity.IDLE)
                        }
                        _state.value = if (captureMode == CaptureMode.OFFLINE_HANDS_FREE) {
                            VoiceEngineState.LISTENING
                        } else {
                            VoiceEngineState.IDLE
                        }
                        _events.trySend(VoiceEngineEvent.SpeakFinished(utteranceId, finishedText))
                    }
                }
            } finally {
                val wasNormalFinish = !ttsAborted.get() && activeUtteranceId == null && currentGeneration.get() == genId
                if (!wasNormalFinish && currentGeneration.get() == genId) {
                    player.stopImmediate()
                    synchronized(turnTakerLock) {
                        turnTaker.setAgent(frameClockMs, AgentActivity.IDLE)
                    }
                    if (_state.value == VoiceEngineState.SPEAKING || _state.value == VoiceEngineState.PROCESSING) {
                        _state.value = if (captureMode == CaptureMode.OFFLINE_HANDS_FREE) {
                            VoiceEngineState.LISTENING
                        } else {
                            VoiceEngineState.IDLE
                        }
                    }
                }
                if (activeUtteranceId == utteranceId) {
                    activeUtteranceId = null
                }
            }
        }
        activeSpeechJob = job
        return job
    }

    private fun emitFirstAudioIfNeeded(utteranceId: String, text: String) {
        if (firstAudioEmitted.compareAndSet(false, true)) {
            val now = System.currentTimeMillis()
            val eos = _metrics.value.endOfSpeechAtMs
            val latency = eos?.let { (now - it).coerceAtLeast(0L) }
            _metrics.value = _metrics.value.copy(
                firstReplyAudioAtMs = now,
                endOfSpeechToFirstAudioMs = latency,
            )
            voiceMetrics.markFirstAudio(VoiceLatencyMode.OFFLINE, now)
            _events.trySend(
                VoiceEngineEvent.SpeakStarted(
                    utteranceId = utteranceId,
                    text = text,
                    firstAudioAtMs = now,
                ),
            )
        }
    }

    override fun interrupt(): String {
        val aborted = abortPlaybackAndSynthesis(emitBargeIn = false, recordInterruptionMetrics = true)
        val heard = aborted.heardText
        val now = System.currentTimeMillis()
        _metrics.value = _metrics.value.copy(lastBargeInAtMs = now)
        voiceMetrics.markBargeIn(VoiceLatencyMode.OFFLINE, heard.length, now)
        _state.value = if (captureMode == CaptureMode.OFFLINE_HANDS_FREE) {
            VoiceEngineState.LISTENING
        } else {
            VoiceEngineState.IDLE
        }
        return heard
    }

    fun startConnectedAudio(
        sampleRate: Int,
        onMicPcm16: (ShortArray) -> Unit,
        onBargeIn: (Long) -> Unit,
    ) {
        connectedSampleRate = sampleRate.coerceAtLeast(8_000)
        connectedAudioCallback = onMicPcm16
        connectedBargeInCallback = onBargeIn
        synchronized(connectedPlaybackLock) {
            connectedSpeaking = false
            connectedFirstAudioEmitted = false
            connectedUtteranceGeneration = 0L
            player.beginUtterance()
        }
        captureMode = CaptureMode.CONNECTED_WS
        frameClockMs = 0L
        ensureVadOnly()
        vad?.reset()
        synchronized(turnTakerLock) {
            val grace = if (audioSource.echoCancelled) 80L else 220L
            turnTaker = TurnTaker(TurnConfig(postAgentGraceMs = grace))
        }
        startAudioCapture()
    }

    fun setConnectedSpeaking(speaking: Boolean) {
        synchronized(connectedPlaybackLock) {
            val wasSpeaking = connectedSpeaking
            connectedSpeaking = speaking
            if (speaking && !wasSpeaking) {
                connectedFirstAudioEmitted = false
                connectedUtteranceGeneration = player.beginUtterance()
            } else if (!speaking && wasSpeaking) {
                connectedFirstAudioEmitted = false
                connectedUtteranceGeneration = 0L
            }
        }
        synchronized(turnTakerLock) {
            turnTaker.setAgent(
                frameClockMs,
                if (speaking) AgentActivity.SPEAKING else AgentActivity.IDLE,
            )
        }
    }

    fun playConnectedAudioFrame(pcm16: ShortArray, onFirstAudio: () -> Unit) {
        if (muted || pcm16.isEmpty()) return
        val gen = synchronized(connectedPlaybackLock) {
            if (!connectedSpeaking) return
            val g = connectedUtteranceGeneration
            if (g == 0L || g != player.currentGeneration()) return
            g
        }
        player.playPcm16Chunk(gen, pcm16, connectedSampleRate) {
            if (!connectedFirstAudioEmitted) {
                connectedFirstAudioEmitted = true
                onFirstAudio()
            }
        }
    }

    fun stopConnectedAudio(): Long {
        val played = synchronized(connectedPlaybackLock) {
            connectedSpeaking = false
            connectedUtteranceGeneration = 0L
            player.stopImmediate()
        }
        if (captureMode == CaptureMode.CONNECTED_WS) {
            captureMode = CaptureMode.NONE
            audioSource.stop()
        }
        connectedAudioCallback = null
        connectedBargeInCallback = null
        return played
    }

    fun interruptConnectedPlayback(): Long {
        val played = synchronized(connectedPlaybackLock) {
            connectedSpeaking = false
            connectedUtteranceGeneration = 0L
            player.stopImmediate()
        }
        synchronized(turnTakerLock) {
            turnTaker.setAgent(frameClockMs, AgentActivity.IDLE)
        }
        player.lastStopFlushMs().takeIf { it >= 0L }?.let { lastStopFlushMs = it }
        return played
    }

    private fun abortPlaybackAndSynthesis(
        emitBargeIn: Boolean,
        recordInterruptionMetrics: Boolean = emitBargeIn,
    ): AbortResult {
        val wasSupertonic = loadedTtsDir != null || spokenLedger.samples > 0L
        ttsAborted.set(true)
        currentGeneration.incrementAndGet()
        val played = player.stopImmediate()
        activeSpeechJob?.cancel()
        activeSpeechJob = null
        val cancelledLlm = onBargeInCancelInference()
        if (recordInterruptionMetrics) {
            player.lastStopFlushMs().takeIf { it >= 0L }?.let { lastStopFlushMs = it }
            lastBargeInCancelledLlm = cancelledLlm
        }
        synchronized(turnTakerLock) {
            turnTaker.setAgent(frameClockMs, AgentActivity.IDLE)
        }
        val heard = if (wasSupertonic) {
            spokenLedger.heard(played).text
        } else {
            fallbackTts.interrupt()
        }
        if (emitBargeIn) {
            val now = System.currentTimeMillis()
            _metrics.value = _metrics.value.copy(lastBargeInAtMs = now)
            voiceMetrics.markBargeIn(VoiceLatencyMode.OFFLINE, heard.length, now)
            _events.trySend(VoiceEngineEvent.BargeInDetected(heard, now))
        }
        return AbortResult(played, heard)
    }

    private fun startAudioCapture() {
        audioSource.start(
            onFrame = { frame ->
                handleAudioFrame(frame)
            },
            onError = { err ->
                if (captureMode == CaptureMode.OFFLINE_HANDS_FREE || captureMode == CaptureMode.OFFLINE_PTT) {
                    captureMode = CaptureMode.NONE
                    pttDown = false
                    releaseActiveStreams()
                    synchronized(turnTakerLock) {
                        turnTaker.reset()
                    }
                    _state.value = VoiceEngineState.IDLE
                }
                _events.trySend(VoiceEngineEvent.Error(err))
            },
        )
        voiceMetrics.updateCapabilities(aecEnabled = audioSource.echoCancelled)
    }

    private fun handleAudioFrame(rawFrame: ShortArray) {
        val frame = if (muted) ShortArray(rawFrame.size) else rawFrame
        val mode = captureMode
        if (mode == CaptureMode.NONE) return

        if (mode == CaptureMode.CONNECTED_WS) {
            if (!muted) {
                connectedAudioCallback?.invoke(frame)
            }
            val floatFrame = toFloatArray(frame)
            val micRms = computeRms(floatFrame)
            if (!connectedSpeaking) {
                val micBands = if (!muted && micRms >= 0.0005f) {
                    audioSource.latestSpectrumBands
                } else {
                    FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                }
                _events.trySend(
                    VoiceEngineEvent.SpeechLevel(
                        rms = micRms,
                        speaking = !muted && micRms >= 0.015f,
                        bands = micBands,
                    ),
                )
            }
            if (connectedSpeaking && !muted) {
                val prob = computeVadProb(floatFrame)
                frameClockMs += 32L
                val events = synchronized(turnTakerLock) {
                    turnTaker.frame(frameClockMs, prob)
                }
                for (ev in events) {
                    when (ev) {
                        is TurnEvent.Duck -> player.setDucking(ev.on)
                        is TurnEvent.BargeIn -> {
                            val played = synchronized(connectedPlaybackLock) {
                                connectedSpeaking = false
                                connectedUtteranceGeneration = 0L
                                player.stopImmediate()
                            }
                            player.lastStopFlushMs().takeIf { it >= 0L }?.let { lastStopFlushMs = it }
                            connectedBargeInCallback?.invoke(played)
                        }
                        else -> Unit
                    }
                }
            }
            return
        }

        ringBuffer.push(frame)
        val totalSamplesAfterPush = ringBuffer.totalSamplesWritten()
        frameClockMs = totalSamplesAfterPush / 16L
        val floatFrame = toFloatArray(frame)
        val rms = computeRms(floatFrame)
        val bands = if (!muted && rms >= 0.0005f) {
            audioSource.latestSpectrumBands
        } else {
            FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        }

        if (mode == CaptureMode.OFFLINE_PTT) {
            if (pttDown) {
                feedActiveStreamIfNeeded(frame, floatFrame, totalSamplesAfterPush)
                _events.trySend(VoiceEngineEvent.SpeechLevel(rms, speaking = true, bands = bands))
            }
            return
        }

        val prob = computeVadProb(floatFrame)
        _events.trySend(VoiceEngineEvent.SpeechLevel(rms, speaking = prob >= 0.50f, bands = bands))

        val turnEvents = synchronized(turnTakerLock) {
            turnTaker.frame(frameClockMs, prob)
        }

        for (ev in turnEvents) {
            when (ev) {
                is TurnEvent.SpeechStart -> {
                    ensureActiveStreamWithPreRoll(ev.audioFromMs, totalSamplesAfterPush)
                    _state.value = VoiceEngineState.LISTENING
                }
                is TurnEvent.OverlapStart -> {
                    ensureOverlapStreamWithPreRoll(ev.audioFromMs, totalSamplesAfterPush)
                }
                is TurnEvent.Duck -> {
                    player.setDucking(ev.on)
                }
                is TurnEvent.OverlapEnd, is TurnEvent.Backchannel -> {
                    releaseOverlapStream()
                    player.setDucking(false)
                }
                is TurnEvent.BargeIn -> {
                    abortPlaybackAndSynthesis(emitBargeIn = true)
                    promoteOverlapToActiveStream(ev.audioFromMs, totalSamplesAfterPush)
                    _state.value = VoiceEngineState.LISTENING
                }
                is TurnEvent.TurnEnd -> {
                    val asrText = finishActiveStreamText()
                    val finalText = asrText.ifBlank { ev.text }.trim()
                    if (finalText.isNotEmpty()) {
                        val eosMs = System.currentTimeMillis()
                        markUserSpeechEnd(eosMs)
                        voiceMetrics.markEndOfSpeech(VoiceLatencyMode.OFFLINE, eosMs)
                        _state.value = VoiceEngineState.PROCESSING
                        _events.trySend(VoiceEngineEvent.FinalTranscript(finalText, eosMs))
                    } else if (captureMode == CaptureMode.OFFLINE_HANDS_FREE) {
                        _state.value = VoiceEngineState.LISTENING
                    }
                }
                is TurnEvent.Noise -> {
                    synchronized(asrLock) {
                        activeStream?.release()
                        activeStream = null
                        activeStreamFedSamples = 0L
                    }
                    lastPartialText = ""
                }
                else -> Unit
            }
        }

        feedActiveStreamIfNeeded(frame, floatFrame, totalSamplesAfterPush)
        feedOverlapStreamIfNeeded(floatFrame, totalSamplesAfterPush)
    }

    private fun ensureActiveStreamWithPreRoll(audioFromMs: Long, totalSamplesAfterPush: Long) {
        synchronized(asrLock) {
            if (activeStream != null) return
            overlapStream?.release()
            overlapStream = null
            overlapStreamFedSamples = 0L
            val rec = recognizer ?: return
            val stream = rec.createStream()
            val preStart = (audioFromMs * 16L).coerceAtLeast(0L)
            val pre = ringBuffer.readSince(preStart)
            preSpeechRetainedMs = (pre.size.toLong() * 1000L) / 16_000L
            if (pre.size < 4_800) {
                stream.acceptWaveform(FloatArray(4_800 - pre.size), 16_000)
            }
            if (pre.isNotEmpty()) {
                stream.acceptWaveform(toFloatArray(pre), 16_000)
                decodeAvailableLocked(rec, stream)
            }
            activeStream = stream
            activeStreamFedSamples = totalSamplesAfterPush
            lastPartialText = ""
        }
    }

    private fun ensureOverlapStreamWithPreRoll(audioFromMs: Long, totalSamplesAfterPush: Long) {
        synchronized(asrLock) {
            overlapStream?.release()
            val rec = recognizer ?: return
            val stream = rec.createStream()
            val preStart = (audioFromMs * 16L).coerceAtLeast(0L)
            val pre = ringBuffer.readSince(preStart)
            preSpeechRetainedMs = (pre.size.toLong() * 1000L) / 16_000L
            if (pre.size < 4_800) {
                stream.acceptWaveform(FloatArray(4_800 - pre.size), 16_000)
            }
            if (pre.isNotEmpty()) {
                stream.acceptWaveform(toFloatArray(pre), 16_000)
                decodeAvailableLocked(rec, stream)
            }
            overlapStream = stream
            overlapStreamFedSamples = totalSamplesAfterPush
        }
    }

    private fun promoteOverlapToActiveStream(audioFromMs: Long, totalSamplesAfterPush: Long) {
        synchronized(asrLock) {
            activeStream?.release()
            val promoted = overlapStream
            overlapStream = null
            if (promoted != null) {
                activeStream = promoted
                val rec = recognizer
                if (rec != null && totalSamplesAfterPush > overlapStreamFedSamples) {
                    val missing = ringBuffer.readSince(overlapStreamFedSamples)
                    if (missing.isNotEmpty()) {
                        promoted.acceptWaveform(toFloatArray(missing), 16_000)
                        decodeAvailableLocked(rec, promoted)
                    }
                }
                activeStreamFedSamples = totalSamplesAfterPush
                overlapStreamFedSamples = 0L
                val partial = rec?.getResult(promoted)?.text?.trim().orEmpty()
                lastPartialText = partial
                if (partial.isNotEmpty()) {
                    _events.trySend(VoiceEngineEvent.PartialTranscript(partial))
                }
            } else {
                activeStream = null
                overlapStreamFedSamples = 0L
                ensureActiveStreamWithPreRoll(audioFromMs, totalSamplesAfterPush)
            }
        }
    }

    private fun releaseOverlapStream() {
        synchronized(asrLock) {
            overlapStream?.release()
            overlapStream = null
            overlapStreamFedSamples = 0L
        }
    }

    private fun feedActiveStreamIfNeeded(
        @Suppress("UNUSED_PARAMETER") frame: ShortArray,
        floatFrame: FloatArray,
        totalSamplesAfterPush: Long,
    ) {
        var partialToEmit: String? = null
        synchronized(asrLock) {
            val stream = activeStream ?: return
            val rec = recognizer ?: return
            if (totalSamplesAfterPush > activeStreamFedSamples) {
                val deltaCount = (totalSamplesAfterPush - activeStreamFedSamples).toInt()
                if (deltaCount == floatFrame.size) {
                    stream.acceptWaveform(floatFrame, 16_000)
                } else {
                    val missing = ringBuffer.readSince(activeStreamFedSamples)
                    if (missing.isNotEmpty()) {
                        stream.acceptWaveform(toFloatArray(missing), 16_000)
                    }
                }
                activeStreamFedSamples = totalSamplesAfterPush
            }
            decodeAvailableLocked(rec, stream)
            val txt = rec.getResult(stream).text.trim()
            if (txt.isNotEmpty() && txt != lastPartialText) {
                lastPartialText = txt
                partialToEmit = txt
            }
        }
        partialToEmit?.let { txt ->
            _events.trySend(VoiceEngineEvent.PartialTranscript(txt))
            synchronized(turnTakerLock) {
                turnTaker.transcript(frameClockMs, txt)
            }
        }
    }

    private fun feedOverlapStreamIfNeeded(floatFrame: FloatArray, totalSamplesAfterPush: Long) {
        var overlapText: String? = null
        synchronized(asrLock) {
            val stream = overlapStream ?: return
            val rec = recognizer ?: return
            if (totalSamplesAfterPush > overlapStreamFedSamples) {
                val deltaCount = (totalSamplesAfterPush - overlapStreamFedSamples).toInt()
                if (deltaCount == floatFrame.size) {
                    stream.acceptWaveform(floatFrame, 16_000)
                } else {
                    val missing = ringBuffer.readSince(overlapStreamFedSamples)
                    if (missing.isNotEmpty()) {
                        stream.acceptWaveform(toFloatArray(missing), 16_000)
                    }
                }
                overlapStreamFedSamples = totalSamplesAfterPush
            }
            decodeAvailableLocked(rec, stream)
            overlapText = rec.getResult(stream).text.trim()
        }
        val txt = overlapText ?: return
        if (txt.isNotEmpty()) {
            val overlapEvents = synchronized(turnTakerLock) {
                turnTaker.transcript(frameClockMs, txt)
            }
            for (ev in overlapEvents) {
                when (ev) {
                    is TurnEvent.BargeIn -> {
                        abortPlaybackAndSynthesis(emitBargeIn = true)
                        promoteOverlapToActiveStream(ev.audioFromMs, totalSamplesAfterPush)
                        _state.value = VoiceEngineState.LISTENING
                    }
                    is TurnEvent.Backchannel -> {
                        releaseOverlapStream()
                        player.setDucking(false)
                    }
                    else -> Unit
                }
            }
        }
    }

    private fun finishActiveStreamText(): String {
        synchronized(asrLock) {
            val stream = activeStream ?: return ""
            val rec = recognizer
            activeStream = null
            activeStreamFedSamples = 0L
            lastPartialText = ""
            return try {
                if (rec != null) {
                    stream.acceptWaveform(FloatArray(1600), 16_000)
                    stream.inputFinished()
                    decodeAvailableLocked(rec, stream)
                    rec.getResult(stream).text.trim()
                } else {
                    ""
                }
            } finally {
                stream.release()
            }
        }
    }

    private fun decodeAvailableLocked(rec: OnlineRecognizer, stream: OnlineStream) {
        var guard = 0
        while (rec.isReady(stream) && guard++ < 64) {
            rec.decode(stream)
        }
    }

    private fun computeVadProb(floatFrame: FloatArray): Float {
        val v = vad ?: return energyFallbackProb(floatFrame)
        return try {
            v.compute(floatFrame)
        } catch (_: Throwable) {
            energyFallbackProb(floatFrame)
        }
    }

    private fun energyFallbackProb(floatFrame: FloatArray): Float {
        val rms = computeRms(floatFrame)
        return if (rms >= 0.02f) 0.8f else 0.05f
    }

    private fun ensureVadOnly(): Boolean {
        synchronized(modelLock) {
            if (vad != null) return true
            val vadFile = modelStorage.resolveVadModelFile() ?: return false
            return try {
                val cfg = VadModelConfig(
                    sileroVadModelConfig = SileroVadModelConfig(
                        model = vadFile.absolutePath,
                        threshold = 0.50f,
                        minSilenceDuration = 0.064f,
                        minSpeechDuration = 0.032f,
                        windowSize = 512,
                        maxSpeechDuration = 30.0f,
                    ),
                    sampleRate = 16_000,
                    numThreads = 1,
                    provider = "cpu",
                    debug = false,
                )
                vad = Vad(assetManager = null, config = cfg)
                true
            } catch (_: Throwable) {
                vad = null
                false
            }
        }
    }

    private fun ensureSpeechRecognitionModels(): Boolean {
        synchronized(modelLock) {
            ensureVadOnly()
            if (vad == null) return false
            val asrInstalled = modelStorage.resolveActiveAsr() ?: return false
            if (recognizer != null && loadedAsrId == asrInstalled.spec.id) return true
            releaseAsrLocked()

            val dir = asrInstalled.directory
            val spec = asrInstalled.spec
            val encoder: String
            val decoder: String
            val joiner: String
            val tokens: String
            when (spec.id) {
                ModelManifest.ID_ZIPFORMER_EN_20M -> {
                    encoder = File(dir, "encoder-epoch-99-avg-1.int8.onnx").absolutePath
                    decoder = File(dir, "decoder-epoch-99-avg-1.int8.onnx").absolutePath
                    joiner = File(dir, "joiner-epoch-99-avg-1.int8.onnx").absolutePath
                    tokens = File(dir, "tokens.txt").absolutePath
                }
                ModelManifest.ID_ZIPFORMER_EN_2023_06 -> {
                    encoder = File(dir, "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx").absolutePath
                    decoder = File(dir, "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx").absolutePath
                    joiner = File(dir, "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx").absolutePath
                    tokens = File(dir, "tokens.txt").absolutePath
                }
                else -> {
                    encoder = File(dir, "encoder.int8.onnx").absolutePath
                    decoder = File(dir, "decoder.int8.onnx").absolutePath
                    joiner = File(dir, "joiner.int8.onnx").absolutePath
                    tokens = File(dir, "tokens.txt").absolutePath
                }
            }

            return try {
                val cfg = OnlineRecognizerConfig(
                    featConfig = FeatureConfig(
                        sampleRate = 16_000,
                        featureDim = spec.asrFeatureDim,
                    ),
                    modelConfig = OnlineModelConfig(
                        transducer = OnlineTransducerModelConfig(
                            encoder = encoder,
                            decoder = decoder,
                            joiner = joiner,
                        ),
                        tokens = tokens,
                        numThreads = 2,
                        debug = false,
                        provider = "cpu",
                        modelType = spec.asrModelType,
                    ),
                    enableEndpoint = false,
                    decodingMethod = "greedy_search",
                )
                recognizer = OnlineRecognizer(assetManager = null, config = cfg)
                loadedAsrId = spec.id
                refreshDiagnosticsLabels()
                true
            } catch (_: Throwable) {
                recognizer = null
                loadedAsrId = null
                false
            }
        }
    }

    private fun ensureTtsModel(): OfflineTts? {
        synchronized(modelLock) {
            val dir = modelStorage.resolveSupertonicDir() ?: return null
            if (offlineTts != null && loadedTtsDir == dir.absolutePath) {
                return offlineTts
            }
            releaseTtsLocked()
            return try {
                val cfg = OfflineTtsConfig(
                    model = OfflineTtsModelConfig(
                        supertonic = OfflineTtsSupertonicModelConfig(
                            durationPredictor = File(dir, "duration_predictor.int8.onnx").absolutePath,
                            textEncoder = File(dir, "text_encoder.int8.onnx").absolutePath,
                            vectorEstimator = File(dir, "vector_estimator.int8.onnx").absolutePath,
                            vocoder = File(dir, "vocoder.int8.onnx").absolutePath,
                            ttsJson = File(dir, "tts.json").absolutePath,
                            unicodeIndexer = File(dir, "unicode_indexer.bin").absolutePath,
                            voiceStyle = File(dir, "voice.bin").absolutePath,
                        ),
                        numThreads = 2,
                        debug = false,
                        provider = "cpu",
                    ),
                    maxNumSentences = 1,
                    silenceScale = 0.2f,
                )
                OfflineTts(assetManager = null, config = cfg).also {
                    offlineTts = it
                    loadedTtsDir = dir.absolutePath
                    refreshDiagnosticsLabels()
                }
            } catch (_: Throwable) {
                offlineTts = null
                loadedTtsDir = null
                null
            }
        }
    }

    private fun releaseActiveStreams() {
        synchronized(asrLock) {
            activeStream?.release()
            activeStream = null
            overlapStream?.release()
            overlapStream = null
            activeStreamFedSamples = 0L
            overlapStreamFedSamples = 0L
            lastPartialText = ""
        }
    }

    private fun releaseAsrLocked() {
        releaseActiveStreams()
        try {
            recognizer?.release()
        } catch (_: Throwable) {
        }
        recognizer = null
        loadedAsrId = null
    }

    private fun releaseTtsLocked() {
        synchronized(ttsLock) {
            try {
                offlineTts?.release()
            } catch (_: Throwable) {
            }
            offlineTts = null
            loadedTtsDir = null
        }
    }

    override fun release() {
        captureMode = CaptureMode.NONE
        abortPlaybackAndSynthesis(emitBargeIn = false, recordInterruptionMetrics = false)
        audioSource.release()
        player.release()
        fallbackTts.release()
        synchronized(modelLock) {
            releaseAsrLocked()
            releaseTtsLocked()
            try {
                vad?.release()
            } catch (_: Throwable) {
            }
            vad = null
        }
        scope.cancel()
    }

    private fun toFloatArray(pcm: ShortArray): FloatArray =
        FloatArray(pcm.size) { i -> pcm[i] / 32768.0f }

    private fun computeRms(samples: FloatArray): Float {
        if (samples.isEmpty()) return 0f
        var sum = 0.0
        for (s in samples) {
            sum += s * s
        }
        return sqrt(sum / samples.size).toFloat()
    }
}
