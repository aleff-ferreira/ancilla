package com.ancilla.companion.core.voice

import android.util.Log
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
