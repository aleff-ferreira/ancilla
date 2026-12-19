package com.ancilla.companion.core.voice

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow

data class VoiceLatencyMetrics(
    val endOfSpeechAtMs: Long? = null,
    val firstReplyAudioAtMs: Long? = null,
    val endOfSpeechToFirstAudioMs: Long? = null,
    val lastBargeInAtMs: Long? = null,
)

enum class VoiceEngineState {
    IDLE,
    LISTENING,
    PROCESSING,
    SPEAKING,
}

sealed class VoiceEngineEvent {
    data class PartialTranscript(val text: String) : VoiceEngineEvent()
    data class FinalTranscript(val text: String, val endOfSpeechAtMs: Long) : VoiceEngineEvent()
    data class SpeechLevel(
        val rms: Float,
        val speaking: Boolean,
        val bands: FloatArray = FloatArray(8),
    ) : VoiceEngineEvent() {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is SpeechLevel) return false
            return rms == other.rms && speaking == other.speaking && bands.contentEquals(other.bands)
        }

        override fun hashCode(): Int {
            var result = rms.hashCode()
            result = 31 * result + speaking.hashCode()
            result = 31 * result + bands.contentHashCode()
            return result
        }
    }
    data class BargeInDetected(val heardPrefix: String, val atMs: Long) : VoiceEngineEvent()
    data class SpeakStarted(val utteranceId: String, val text: String, val firstAudioAtMs: Long) : VoiceEngineEvent()
    data class SpeakFinished(val utteranceId: String, val heardText: String) : VoiceEngineEvent()
    data class Error(val message: String) : VoiceEngineEvent()
}

interface VoiceEngine {
    val state: StateFlow<VoiceEngineState>
    val metrics: StateFlow<VoiceLatencyMetrics>
    val events: Flow<VoiceEngineEvent>
    val isOfflineSpeechReady: Boolean

    fun startHandsFree()
    fun stopListening()
    fun setPushToTalk(down: Boolean)
    fun setMuted(muted: Boolean)
    fun speak(utteranceId: String, text: String)
    fun interrupt(): String
    fun release()
}
