package com.ancilla.companion.core.voice

import android.util.Log
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sqrt
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class VoiceLatencyMode {
    OFFLINE,
    CONNECTED_WS,
    CONNECTED_HTTP,
}

data class VoiceDiagnosticsSnapshot(
    val offlineLastMs: Long? = null,
    val offlineMedianMs: Long? = null,
    val offlineTurnCount: Int = 0,
    val connectedLastMs: Long? = null,
    val connectedMedianMs: Long? = null,
    val connectedTurnCount: Int = 0,
    val bargeInCount: Int = 0,
    val lastBargeInAtMs: Long? = null,
    val lastHeardOffsetChars: Int = 0,
    val aecEnabled: Boolean = false,
    val activeAsrLabel: String = "Not provisioned",
    val activeTtsLabel: String = "System TTS fallback",
    val activeLlmLabel: String = "Continuity Recall",
    val activeBackendLabel: String = "CPU",
)

class AncillaVoiceMetrics {
    companion object {
        const val TAG = "AncillaVoiceMetrics"
        private const val MAX_WINDOW = 25
    }

    private val lock = Any()
    private val offlineWindow = ArrayDeque<Long>()
    private val connectedWindow = ArrayDeque<Long>()
    private var pendingEosMs: Long? = null
    private var pendingMode: VoiceLatencyMode? = null
    private var recordedFirstAudioForCurrentTurn = false

    private val _snapshot = MutableStateFlow(VoiceDiagnosticsSnapshot())
    val snapshot: StateFlow<VoiceDiagnosticsSnapshot> = _snapshot.asStateFlow()

    fun updateCapabilities(
        aecEnabled: Boolean? = null,
        asrLabel: String? = null,
        ttsLabel: String? = null,
        llmLabel: String? = null,
        backendLabel: String? = null,
    ) {
        synchronized(lock) {
            _snapshot.value = _snapshot.value.copy(
                aecEnabled = aecEnabled ?: _snapshot.value.aecEnabled,
                activeAsrLabel = asrLabel ?: _snapshot.value.activeAsrLabel,
                activeTtsLabel = ttsLabel ?: _snapshot.value.activeTtsLabel,
                activeLlmLabel = llmLabel ?: _snapshot.value.activeLlmLabel,
                activeBackendLabel = backendLabel ?: _snapshot.value.activeBackendLabel,
            )
        }
    }

    fun markEndOfSpeech(
        mode: VoiceLatencyMode,
        eosMs: Long = System.currentTimeMillis(),
        modelId: String = _snapshot.value.activeLlmLabel,
    ) {
        val aec: Boolean
        synchronized(lock) {
            pendingEosMs = eosMs
            pendingMode = mode
            recordedFirstAudioForCurrentTurn = false
            aec = _snapshot.value.aecEnabled
        }
        emitLog(
            "mode=${mode.name} event=EOS endOfSpeechMs=$eosMs aecEnabled=$aec modelId=${sanitize(modelId)}",
        )
    }

    fun markFirstAudio(
        mode: VoiceLatencyMode,
        firstAudioMs: Long = System.currentTimeMillis(),
        modelId: String = _snapshot.value.activeLlmLabel,
    ): Long? {
        val latencyMs: Long
        val medianMs: Long
        val aec: Boolean
        synchronized(lock) {
            if (recordedFirstAudioForCurrentTurn) return null
            val eosMs = pendingEosMs ?: return null
            recordedFirstAudioForCurrentTurn = true
            latencyMs = (firstAudioMs - eosMs).coerceAtLeast(0L)
            aec = _snapshot.value.aecEnabled
            val effectiveMode = pendingMode ?: mode
            if (effectiveMode == VoiceLatencyMode.OFFLINE) {
                offlineWindow.addLast(latencyMs)
                while (offlineWindow.size > MAX_WINDOW) offlineWindow.removeFirst()
                medianMs = computeMedian(offlineWindow)
                _snapshot.value = _snapshot.value.copy(
                    offlineLastMs = latencyMs,
                    offlineMedianMs = medianMs,
                    offlineTurnCount = _snapshot.value.offlineTurnCount + 1,
                )
            } else {
                connectedWindow.addLast(latencyMs)
                while (connectedWindow.size > MAX_WINDOW) connectedWindow.removeFirst()
                medianMs = computeMedian(connectedWindow)
                _snapshot.value = _snapshot.value.copy(
                    connectedLastMs = latencyMs,
                    connectedMedianMs = medianMs,
                    connectedTurnCount = _snapshot.value.connectedTurnCount + 1,
                )
            }
            emitLog(
                "mode=${effectiveMode.name} event=FIRST_AUDIO endOfSpeechMs=$eosMs firstAudioMs=$firstAudioMs " +
                    "latencyMs=$latencyMs medianLatencyMs=$medianMs aecEnabled=$aec modelId=${sanitize(modelId)}",
            )
            return latencyMs
        }
    }

    fun markBargeIn(
        mode: VoiceLatencyMode,
        heardChars: Int,
        atMs: Long = System.currentTimeMillis(),
        modelId: String = _snapshot.value.activeLlmLabel,
    ) {
        val aec: Boolean
        synchronized(lock) {
            aec = _snapshot.value.aecEnabled
            _snapshot.value = _snapshot.value.copy(
                bargeInCount = _snapshot.value.bargeInCount + 1,
                lastBargeInAtMs = atMs,
                lastHeardOffsetChars = heardChars,
            )
        }
        emitLog(
            "mode=${mode.name} event=BARGE_IN atMs=$atMs bargeInHeardChars=$heardChars aecEnabled=$aec modelId=${sanitize(modelId)}",
        )
    }

    fun markTurnComplete(
        mode: VoiceLatencyMode,
        totalMs: Long,
        modelId: String = _snapshot.value.activeLlmLabel,
    ) {
        val aec = synchronized(lock) { _snapshot.value.aecEnabled }
        emitLog(
            "mode=${mode.name} event=TURN_COMPLETE totalMs=$totalMs aecEnabled=$aec modelId=${sanitize(modelId)}",
        )
    }

    private fun computeMedian(values: Collection<Long>): Long {
        if (values.isEmpty()) return 0L
        val sorted = values.sorted()
        val mid = sorted.size / 2
        return if (sorted.size % 2 == 1) {
            sorted[mid]
        } else {
            (sorted[mid - 1] + sorted[mid]) / 2L
        }
    }

    private fun sanitize(value: String): String =
        value.replace(Regex("""\s+"""), "_")

    private fun emitLog(line: String) {
        try {
            Log.i(TAG, line)
        } catch (_: Throwable) {
        }
    }
}

/**
 * Lightweight 8-band Goertzel spectral analyzer over PCM audio frames.
 * Maps speech energy cleanly across 8 log-spaced frequency centers (`120 Hz .. 5.8 kHz`)
 * with NaN/Infinity guards and exact zero output during silence.
 */
object AudioSpectrumAnalyzer {
    const val BAND_COUNT = 8
    private val CENTER_FREQS_HZ = floatArrayOf(120f, 240f, 480f, 860f, 1450f, 2400f, 3800f, 5800f)
    private val hannWindowCache = ConcurrentHashMap<Int, DoubleArray>()

    private fun getHannWindow(n: Int): DoubleArray {
        hannWindowCache[n]?.let { return it }
        val denom = (n - 1).coerceAtLeast(1).toDouble()
        val window = DoubleArray(n) { i ->
            0.5 - 0.5 * cos((2.0 * PI * i) / denom)
        }
        if (hannWindowCache.size < 32) {
            hannWindowCache[n] = window
        }
        return window
    }

    fun compute8BandFromPcm16(
        pcm: ShortArray,
        sampleRate: Int = 16_000,
        offset: Int = 0,
        length: Int = pcm.size - offset,
    ): FloatArray {
        val out = FloatArray(BAND_COUNT)
        if (pcm.isEmpty() || offset < 0 || offset >= pcm.size || length <= 0 || sampleRate <= 0) {
            return out
        }
        val n = min(length, pcm.size - offset).coerceAtMost(1024)
        if (n < 16) return out

        var sumSq = 0.0
        for (i in 0 until n) {
            val s = pcm[offset + i].toDouble() / 32768.0
            sumSq += s * s
        }
        val rms = sqrt(sumSq / n).toFloat()
        if (!rms.isFinite() || rms < 0.0005f) {
            return out
        }

        val hann = getHannWindow(n)
        val nyquistLimit = sampleRate * 0.45f
        val normDenom = (n * 0.5f).coerceAtLeast(1f)
        for (b in 0 until BAND_COUNT) {
            val freq = CENTER_FREQS_HZ[b].coerceAtMost(nyquistLimit)
            val omega = (2.0 * PI * freq) / sampleRate.toDouble()
            val coeff = 2.0 * cos(omega)
            var q1 = 0.0
            var q2 = 0.0
            for (i in 0 until n) {
                val s = pcm[offset + i].toDouble() / 32768.0
                val q0 = coeff * q1 - q2 + s * hann[i]
                q2 = q1
                q1 = q0
            }
            val power = (q1 * q1 + q2 * q2 - q1 * q2 * coeff).coerceAtLeast(0.0)
            val mag = sqrt(power).toFloat() / normDenom
            val bandGain = 4.2f + b * 0.35f
            val normalized = sqrt((mag * bandGain).coerceAtLeast(0f)).coerceIn(0f, 1f)
            out[b] = if (normalized.isFinite()) normalized else 0f
        }
        return out
    }

    fun compute8BandFromFloat(
        samples: FloatArray,
        sampleRate: Int = 16_000,
        offset: Int = 0,
        length: Int = samples.size - offset,
    ): FloatArray {
        val out = FloatArray(BAND_COUNT)
        if (samples.isEmpty() || offset < 0 || offset >= samples.size || length <= 0 || sampleRate <= 0) {
            return out
        }
        val n = min(length, samples.size - offset).coerceAtMost(1024)
        if (n < 16) return out

        var sumSq = 0.0
        for (i in 0 until n) {
            val s = samples[offset + i]
            if (s.isFinite()) {
                sumSq += s * s
            }
        }
        val rms = sqrt(sumSq / n).toFloat()
        if (!rms.isFinite() || rms < 0.0005f) {
            return out
        }

        val hann = getHannWindow(n)
        val nyquistLimit = sampleRate * 0.45f
        val normDenom = (n * 0.5f).coerceAtLeast(1f)
        for (b in 0 until BAND_COUNT) {
            val freq = CENTER_FREQS_HZ[b].coerceAtMost(nyquistLimit)
            val omega = (2.0 * PI * freq) / sampleRate.toDouble()
            val coeff = 2.0 * cos(omega)
            var q1 = 0.0
            var q2 = 0.0
            for (i in 0 until n) {
                val raw = samples[offset + i]
                val s = if (raw.isFinite()) raw.toDouble() else 0.0
                val q0 = coeff * q1 - q2 + s * hann[i]
                q2 = q1
                q1 = q0
            }
            val power = (q1 * q1 + q2 * q2 - q1 * q2 * coeff).coerceAtLeast(0.0)
            val mag = sqrt(power).toFloat() / normDenom
            // Perceptual compression tuned for speech dynamics (~0..1)
            val bandGain = 4.2f + b * 0.35f
            val normalized = sqrt((mag * bandGain).coerceAtLeast(0f)).coerceIn(0f, 1f)
            out[b] = if (normalized.isFinite()) normalized else 0f
        }
        return out
    }

    fun smoothBands(previous: FloatArray, target: FloatArray): FloatArray {
        val out = FloatArray(BAND_COUNT)
        for (i in 0 until BAND_COUNT) {
            val prev = previous.getOrNull(i)?.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0f
            val tgt = target.getOrNull(i)?.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0f
            val next = if (tgt >= prev) {
                prev * 0.38f + tgt * 0.62f
            } else {
                prev * 0.78f + tgt * 0.22f
            }
            out[i] = if (tgt == 0f && next < 0.005f) 0f else next.coerceIn(0f, 1f)
        }
        return out
    }
}
