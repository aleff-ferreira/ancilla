package com.ancilla.companion

import android.content.Context
import com.ancilla.companion.core.model.SyncTurnInput
import com.ancilla.companion.core.models.ModelStorage
import com.k2fsa.sherpa.onnx.GenerationConfig
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File

@Serializable
data class PairingTelemetry(
    val manualPairOk: Boolean? = null,
    val keystorePersisted: Boolean? = null,
    val coldRestartPreserved: Boolean? = null,
    val lanPreferred: Boolean? = null,
    val remoteFallbackOk: Boolean? = null,
    val badPinRejected: Boolean? = null,
    val revokedTokenHandled: Boolean? = null,
    val revokedUiState: String? = null,
)

@Serializable
data class ContinuityTelemetry(
    val roomTablesOk: Boolean? = null,
    val fts5Indexed: Boolean? = null,
    val contextParityOk: Boolean? = null,
    val personaMirrorOk: Boolean? = null,
    val offlineClientTurnId: String? = null,
    val offlineParentServerSeq: Long? = null,
    val outboxFlushed: Boolean? = null,
    val reconciledServerSeq: Long? = null,
    val wipeBeforeCleared: Boolean? = null,
    val oldTurnBlocked: Boolean? = null,
    val tombstonesSuppressed: Boolean? = null,
    val ftsUnicodePunctuationOk: Boolean? = null,
    val midSyncOutboxPreserved: Boolean? = null,
    val partialProfileFallbackOk: Boolean? = null,
)

@Serializable
data class ConnectedTelemetry(
    val textTurnSynced: Boolean? = null,
    val voiceTurnServerSeq: Long? = null,
    val approvalCardRendered: Boolean? = null,
    val approvalAllowLabel: String? = null,
    val approvalDenyLabel: String? = null,
    val approvalApprovedResumed: Boolean? = null,
    val desktopSseTurnUpdated: Boolean? = null,
    val approvalDeniedCancelled: Boolean? = null,
    val midTurnDropOfflineUi: Boolean? = null,
    val doubleTapSingleClientTurnId: Boolean? = null,
    val unreachableHostActionable: Boolean? = null,
    val oversizedInputClamped: Boolean? = null,
)

@Serializable
data class ModelsTelemetry(
    val assetsStaged: List<String>? = null,
    val sha256Verified: Boolean? = null,
    val managerReady: Boolean? = null,
    val offlineLoadNoNetwork: Boolean? = null,
    val footprintMb: Double? = null,
    val corruptSha256Rejected: Boolean? = null,
    val partDownloadCleaned: Boolean? = null,
    val optionalLlmFallbackOk: Boolean? = null,
    val lowStorageBlocked: Boolean? = null,
    val airplaneModeModelsReady: Boolean? = null,
)

@Serializable
data class VoiceTelemetry(
    val airplaneModeAsrText: String? = null,
    val contextAwareReplyText: String? = null,
    val ttsAudioFramesPlayed: Int? = null,
    val textFallbackReplyText: String? = null,
    val offlineEndOfSpeechMs: Long? = null,
    val offlineLatencyMs: Long? = null,
    val connectedEndOfSpeechMs: Long? = null,
    val connectedLatencyMs: Long? = null,
    val silenceIgnored: Boolean? = null,
    val unprovisionedPromptShown: Boolean? = null,
    val shortBlipFiltered: Boolean? = null,
    val blankAsrNotPersisted: Boolean? = null,
    val deniedMicTextFallbackOk: Boolean? = null,
)

@Serializable
data class BargeInTelemetry(
    val audioRecordActiveDuringTts: Boolean? = null,
    val aecAvailable: Boolean? = null,
    val aecActiveDuringTts: Boolean? = null,
    val aecUnavailableReason: String? = null,
    val ringBufferPreSpeechMs: Long? = null,
    val audioTrackFlushMs: Long? = null,
    val llmGenerationCancelled: Boolean? = null,
    val interruptedStored: Boolean? = null,
    val heardPrefixChars: Int? = null,
    val nextWordsCaptured: String? = null,
    val echoNotSelfTriggered: Boolean? = null,
    val doubleBargeInOk: Boolean? = null,
    val tailFrameResolved: Boolean? = null,
    val beforeFirstWordHeardEmpty: Boolean? = null,
    val ringBufferWrapAligned: Boolean? = null,
)

@Serializable
data class LifecycleTelemetry(
    val timeoutErrorClear: Boolean? = null,
    val backgroundThreadPreserved: Boolean? = null,
    val activeConversationId: String? = null,
)

@Serializable
data class T401UtteranceSnapshot(
    val turn: Int,
    val role: String,
    val text: String,
    val heard: String? = null,
    val interrupted: Boolean = false,
)

@Serializable
data class T401Telemetry(
    val deviceId: String? = null,
    val conversationId: String? = null,
    val baselineUtteranceCount: Int? = null,
    val offlinePendingTurnCount: Int? = null,
    val pendingTurnsSnapshot: List<SyncTurnInput> = emptyList(),
    val firstReconnectDeduplicatedAllFalse: Boolean? = null,
    val secondReconnectDeduplicatedAllTrue: Boolean? = null,
    val finalUtterances: List<T401UtteranceSnapshot> = emptyList(),
)

@Serializable
data class T404Telemetry(
    val deviceId: String? = null,
    val secretBlockedLocally: Boolean? = null,
    val benignPersistedLocally: Boolean? = null,
    val offlinePendingCount: Int? = null,
    val mirrorClearedAfterWipe: Boolean? = null,
    val resurrectionBlockedLocally: Boolean? = null,
)

@Serializable
data class E2ETelemetryPayload(
    val pairing: PairingTelemetry = PairingTelemetry(),
    val continuity: ContinuityTelemetry = ContinuityTelemetry(),
    val connected: ConnectedTelemetry = ConnectedTelemetry(),
    val models: ModelsTelemetry = ModelsTelemetry(),
    val voice: VoiceTelemetry = VoiceTelemetry(),
    val bargeIn: BargeInTelemetry = BargeInTelemetry(),
    val lifecycle: LifecycleTelemetry = LifecycleTelemetry(),
    val t401: T401Telemetry? = null,
    val t404: T404Telemetry? = null,
)

object E2ETelemetryStore {
    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = true
        prettyPrint = true
    }

    private val lock = Any()

    fun read(context: Context): E2ETelemetryPayload {
        synchronized(lock) {
            val file = File(context.filesDir, "e2e_telemetry.json")
            return if (file.isFile) {
                try {
                    json.decodeFromString(E2ETelemetryPayload.serializer(), file.readText())
                } catch (_: Throwable) {
                    E2ETelemetryPayload()
                }
            } else {
                E2ETelemetryPayload()
            }
        }
    }

    fun update(context: Context, transform: (E2ETelemetryPayload) -> E2ETelemetryPayload) {
        synchronized(lock) {
            val file = File(context.filesDir, "e2e_telemetry.json")
            val current = if (file.isFile) {
                try {
                    json.decodeFromString(E2ETelemetryPayload.serializer(), file.readText())
                } catch (_: Throwable) {
                    E2ETelemetryPayload()
                }
            } else {
                E2ETelemetryPayload()
            }
            val next = transform(current)
            val tmp = File(context.filesDir, "e2e_telemetry.json.tmp")
            tmp.writeText(json.encodeToString(E2ETelemetryPayload.serializer(), next))
            if (!tmp.renameTo(file)) {
                tmp.copyTo(file, overwrite = true)
                tmp.delete()
            }
        }
    }
}

object E2ESpeechFixture {
    fun synthesize16kPcm(storage: ModelStorage, text: String): ShortArray {
        val dir = storage.resolveSupertonicDir()
            ?: error("Supertonic 3 TTS model directory is not provisioned")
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
        val tts = OfflineTts(assetManager = null, config = cfg)
        return try {
            val gen = tts.generateWithConfig(
                text,
                GenerationConfig(
                    silenceScale = 0.2f,
                    speed = 0.94f,
                    sid = 0,
                    numSteps = 8,
                    extra = mapOf("lang" to "en"),
                ),
            )
            resampleFloatTo16kPcm16(gen.samples, gen.sampleRate)
        } finally {
            tts.release()
        }
    }

    private fun resampleFloatTo16kPcm16(samples: FloatArray, srcRate: Int): ShortArray {
        if (samples.isEmpty()) return ShortArray(0)
        val outLen = ((samples.size.toLong() * 16_000L) / srcRate.toLong()).toInt().coerceAtLeast(1)
        val ratio = srcRate.toDouble() / 16_000.0
        return ShortArray(outLen) { i ->
            val pos = i * ratio
            val idx0 = pos.toInt().coerceIn(0, samples.lastIndex)
            val idx1 = (idx0 + 1).coerceIn(0, samples.lastIndex)
            val frac = pos - idx0
            val v = (samples[idx0] * (1.0 - frac) + samples[idx1] * frac).coerceIn(-1.0, 1.0)
            (v * 32767.0).toInt().toShort()
        }
    }
}
