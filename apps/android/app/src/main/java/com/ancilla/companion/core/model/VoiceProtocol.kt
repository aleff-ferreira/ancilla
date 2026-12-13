package com.ancilla.companion.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

object VoiceProtocol {
    const val PROTOCOL_VERSION = 1
    const val AUDIO_IN: Byte = 0x01
    const val AUDIO_OUT: Byte = 0x02
    const val INPUT_RATE = 16_000
    const val MAX_AUDIO_FRAME_BYTES = 1 + INPUT_RATE * 2
    const val MAX_TEXT_CHARS = 4000
    const val MAX_PAYLOAD = 70_000
    const val HELLO_WITHIN_MS = 8_000L
    const val PING_EVERY_MS = 20_000L

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    @Serializable
    enum class CallMode {
        @SerialName("hands-free")
        HANDS_FREE,

        @SerialName("push-to-talk")
        PUSH_TO_TALK,
    }

    @Serializable
    enum class HandoffMode {
        @SerialName("coexist")
        COEXIST,

        @SerialName("transfer")
        TRANSFER,
    }

    @Serializable
    enum class CallState {
        @SerialName("listening")
        LISTENING,

        @SerialName("thinking")
        THINKING,

        @SerialName("speaking")
        SPEAKING,

        @SerialName("idle")
        IDLE,
    }

    @Serializable
    data class CallApproval(
        val id: String,
        val kind: String,
        val title: String,
        val detail: String,
        val allowLabel: String = "Allow",
        val denyLabel: String = "Deny",
    )

    @Serializable
    data class TurnMetrics(
        val turn: Int,
        val endpointMs: Double? = null,
        val asrMs: Double? = null,
        val firstTokenMs: Double? = null,
        val firstAudioMs: Double? = null,
        val totalMs: Double? = null,
        val modelRequestMs: Double? = null,
        val promptEvalMs: Double? = null,
        val modelQueueMs: Double? = null,
        val modelWakeMs: Double? = null,
        val firstFillerAudioMs: Double? = null,
        val firstAnswerAudioMs: Double? = null,
        val firstPlaybackMs: Double? = null,
        val firstAnswerPlaybackMs: Double? = null,
        val bargeIn: Boolean = false,
        val endpointReason: String? = null,
        val asrRefineMs: Double? = null,
        val asrConfidence: Double? = null,
        val snapshotHit: Boolean? = null,
        val contextCacheHit: Boolean? = null,
        val eotGateSavedMs: Double? = null,
        val groundedEntities: List<String>? = null,
    )

    sealed class ClientMessage {
        data class Hello(
            val v: Int = PROTOCOL_VERSION,
            val mode: CallMode = CallMode.HANDS_FREE,
            val lang: String? = null,
            val echoCancelled: Boolean = true,
            val resume: String? = null,
            val thread: String? = null,
            val project: String? = null,
            val activeSessionId: String? = null,
            val pause: Boolean = false,
            val appControls: Boolean = false,
            val deviceId: String? = null,
            val handoff: HandoffMode = HandoffMode.COEXIST,
        ) : ClientMessage()

        data class Context(
            val sessionId: String?,
            val project: String? = null,
            val route: String? = null,
        ) : ClientMessage()

        data class Mode(val mode: CallMode) : ClientMessage()
        data class Playback(val utterance: Long, val samples: Long) : ClientMessage()
        data class Interrupt(val utterance: Long, val samples: Long) : ClientMessage()
        data class Text(val text: String) : ClientMessage()
        data class Mute(val on: Boolean) : ClientMessage()
        data class Ptt(val down: Boolean) : ClientMessage()
        data class Decide(val id: String, val allow: Boolean) : ClientMessage()
        data object ResumeMic : ClientMessage()
        data object End : ClientMessage()
        data class Ping(val t: Long) : ClientMessage()
    }

    sealed class ServerMessage {
        data class Ready(
            val session: String,
            val sampleRate: Int,
            val engine: String,
            val voice: String,
            val lang: String? = null,
            val resumed: Boolean = false,
            val model: String? = null,
        ) : ServerMessage()

        data class Model(val label: String) : ServerMessage()
        data class MicPaused(val paused: Boolean, val reason: String? = null) : ServerMessage()
        data class State(val state: CallState) : ServerMessage()
        data class Level(val speaking: Boolean) : ServerMessage()
        data class Partial(val turn: Int, val text: String) : ServerMessage()
        data class User(val turn: Int, val text: String, val source: String) : ServerMessage()
        data class Assistant(val turn: Int, val text: String, val done: Boolean) : ServerMessage()
        data class Speaking(val utterance: Long, val turn: Int, val text: String, val samples: Long) : ServerMessage()
        data class SpeakEnd(val utterance: Long) : ServerMessage()
        data class Interrupted(val utterance: Long, val heard: String) : ServerMessage()
        data class Duck(val on: Boolean) : ServerMessage()
        data class Pause(val utterance: Long, val leaseMs: Long) : ServerMessage()
        data class Resume(val utterance: Long, val drop: Boolean = false) : ServerMessage()
        data class Task(val id: String, val title: String, val status: String, val note: String? = null) : ServerMessage()
        data class Approval(val request: CallApproval?) : ServerMessage()
        data class Notice(val level: String, val text: String) : ServerMessage()
        data class Metrics(val metrics: TurnMetrics) : ServerMessage()
        data class Pong(val t: Long) : ServerMessage()
        data class Error(val code: String, val message: String) : ServerMessage()
        data class Ended(val reason: String) : ServerMessage()
    }

    data class AudioOutFrame(
        val utterance: Long,
        val chunk: Long,
        val firstSample: Long,
        val pcm: ShortArray,
    ) {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is AudioOutFrame) return false
            return utterance == other.utterance &&
                chunk == other.chunk &&
                firstSample == other.firstSample &&
                pcm.contentEquals(other.pcm)
        }

        override fun hashCode(): Int {
            var result = utterance.hashCode()
            result = 31 * result + chunk.hashCode()
            result = 31 * result + firstSample.hashCode()
            result = 31 * result + pcm.contentHashCode()
            return result
        }
    }

    fun encodeAudioIn(pcm: ShortArray): ByteArray {
        val out = ByteArray(1 + pcm.size * 2)
        out[0] = AUDIO_IN
        for (i in pcm.indices) {
            val s = pcm[i].toInt()
            out[1 + i * 2] = (s and 0xff).toByte()
            out[2 + i * 2] = ((s ushr 8) and 0xff).toByte()
        }
        return out
    }

    fun parseAudioIn(frame: ByteArray): ShortArray? {
        if (frame.size < 3 || frame.size > MAX_AUDIO_FRAME_BYTES || frame[0] != AUDIO_IN) return null
        val bytes = frame.size - 1
        if (bytes % 2 != 0) return null
        val out = ShortArray(bytes / 2)
        for (i in out.indices) {
            val lo = frame[1 + i * 2].toInt() and 0xff
            val hi = frame[2 + i * 2].toInt() shl 8
            out[i] = (hi or lo).toShort()
        }
        return out
    }

    fun encodeAudioOut(utterance: Long, chunk: Long, firstSample: Long, pcm: ShortArray): ByteArray {
        val out = ByteArray(13 + pcm.size * 2)
        out[0] = AUDIO_OUT
        writeU32LE(out, 1, utterance)
        writeU32LE(out, 5, chunk)
        writeU32LE(out, 9, firstSample)
        for (i in pcm.indices) {
            val s = pcm[i].toInt()
            out[13 + i * 2] = (s and 0xff).toByte()
            out[14 + i * 2] = ((s ushr 8) and 0xff).toByte()
        }
        return out
    }

    fun decodeAudioOut(frame: ByteArray): AudioOutFrame? {
        if (frame.size < 13 || frame[0] != AUDIO_OUT || (frame.size - 13) % 2 != 0) return null
        val utterance = readU32LE(frame, 1)
        val chunk = readU32LE(frame, 5)
        val firstSample = readU32LE(frame, 9)
        val pcm = ShortArray((frame.size - 13) / 2)
        for (i in pcm.indices) {
            val lo = frame[13 + i * 2].toInt() and 0xff
            val hi = frame[14 + i * 2].toInt() shl 8
            pcm[i] = (hi or lo).toShort()
        }
        return AudioOutFrame(utterance, chunk, firstSample, pcm)
    }

    private fun writeU32LE(buf: ByteArray, offset: Int, value: Long) {
        buf[offset] = (value and 0xffL).toByte()
        buf[offset + 1] = ((value ushr 8) and 0xffL).toByte()
        buf[offset + 2] = ((value ushr 16) and 0xffL).toByte()
        buf[offset + 3] = ((value ushr 24) and 0xffL).toByte()
    }

    private fun readU32LE(buf: ByteArray, offset: Int): Long {
        val b0 = buf[offset].toLong() and 0xffL
        val b1 = (buf[offset + 1].toLong() and 0xffL) shl 8
        val b2 = (buf[offset + 2].toLong() and 0xffL) shl 16
        val b3 = (buf[offset + 3].toLong() and 0xffL) shl 24
        return b0 or b1 or b2 or b3
    }

    @Serializable
    private data class WireHello(
        val type: String = "hello",
        val v: Int,
        val mode: CallMode,
        val lang: String?,
        val echoCancelled: Boolean,
        val resume: String?,
        val thread: String?,
        val project: String? = null,
        val activeSessionId: String? = null,
        val pause: Boolean? = null,
        val appControls: Boolean? = null,
        val deviceId: String? = null,
        val handoff: HandoffMode? = null,
    )

    @Serializable
    private data class WireContext(
        val type: String = "context",
        val sessionId: String?,
        val project: String? = null,
        val route: String? = null,
    )

    @Serializable
    private data class WireMode(val type: String = "mode", val mode: CallMode)

    @Serializable
    private data class WireSamples(val type: String, val utterance: Long, val samples: Long)

    @Serializable
    private data class WireText(val type: String = "text", val text: String)

    @Serializable
    private data class WireMute(val type: String = "mute", val on: Boolean)

    @Serializable
    private data class WirePtt(val type: String = "ptt", val down: Boolean)

    @Serializable
    private data class WireDecide(val type: String = "decide", val id: String, val allow: Boolean)

    @Serializable
    private data class WireSimple(val type: String)

    @Serializable
    private data class WirePing(val type: String = "ping", val t: Long)

    fun serializeClientMessage(msg: ClientMessage): String = when (msg) {
        is ClientMessage.Hello -> json.encodeToString(
            WireHello.serializer(),
            WireHello(
                v = msg.v,
                mode = msg.mode,
                lang = msg.lang,
                echoCancelled = msg.echoCancelled,
                resume = msg.resume,
                thread = msg.thread,
                project = msg.project,
                activeSessionId = msg.activeSessionId,
                pause = if (msg.pause) true else null,
                appControls = if (msg.appControls) true else null,
                deviceId = msg.deviceId,
                handoff = msg.handoff,
            ),
        )

        is ClientMessage.Context -> json.encodeToString(
            WireContext.serializer(),
            WireContext(sessionId = msg.sessionId, project = msg.project, route = msg.route),
        )

        is ClientMessage.Mode -> json.encodeToString(WireMode.serializer(), WireMode(mode = msg.mode))

        is ClientMessage.Playback -> json.encodeToString(
            WireSamples.serializer(),
            WireSamples("playback", msg.utterance, msg.samples),
        )

        is ClientMessage.Interrupt -> json.encodeToString(
            WireSamples.serializer(),
            WireSamples("interrupt", msg.utterance, msg.samples),
        )

        is ClientMessage.Text -> json.encodeToString(WireText.serializer(), WireText(text = msg.text))
        is ClientMessage.Mute -> json.encodeToString(WireMute.serializer(), WireMute(on = msg.on))
        is ClientMessage.Ptt -> json.encodeToString(WirePtt.serializer(), WirePtt(down = msg.down))
        is ClientMessage.Decide -> json.encodeToString(WireDecide.serializer(), WireDecide(id = msg.id, allow = msg.allow))
        ClientMessage.ResumeMic -> json.encodeToString(WireSimple.serializer(), WireSimple("resume_mic"))
        ClientMessage.End -> json.encodeToString(WireSimple.serializer(), WireSimple("end"))
        is ClientMessage.Ping -> json.encodeToString(WirePing.serializer(), WirePing(t = msg.t))
    }

    fun parseServerMessage(raw: String): ServerMessage? {
        if (raw.length > MAX_PAYLOAD) return null
        val obj: JsonObject = try {
            json.parseToJsonElement(raw).jsonObject
        } catch (_: Throwable) {
            return null
        }
        val type = obj.str("type") ?: return null
        return when (type) {
            "ready" -> ServerMessage.Ready(
                session = obj.str("session") ?: return null,
                sampleRate = obj.int("sampleRate") ?: return null,
                engine = obj.str("engine") ?: "",
                voice = obj.str("voice") ?: "",
                lang = obj.strOrNull("lang"),
                resumed = obj.bool("resumed") ?: false,
                model = obj.strOrNull("model"),
            )

            "model" -> ServerMessage.Model(obj.str("label") ?: return null)
            "mic_paused" -> ServerMessage.MicPaused(
                paused = obj.bool("paused") ?: return null,
                reason = obj.strOrNull("reason"),
            )

            "state" -> {
                val state = when (obj.str("state")) {
                    "listening" -> CallState.LISTENING
                    "thinking" -> CallState.THINKING
                    "speaking" -> CallState.SPEAKING
                    "idle" -> CallState.IDLE
                    else -> return null
                }
                ServerMessage.State(state)
            }

            "level" -> ServerMessage.Level(obj.bool("speaking") ?: return null)
            "partial" -> ServerMessage.Partial(
                turn = obj.int("turn") ?: return null,
                text = obj.str("text") ?: return null,
            )

            "user" -> ServerMessage.User(
                turn = obj.int("turn") ?: return null,
                text = obj.str("text") ?: return null,
                source = obj.str("source") ?: "voice",
            )

            "assistant" -> ServerMessage.Assistant(
                turn = obj.int("turn") ?: return null,
                text = obj.str("text") ?: return null,
                done = obj.bool("done") ?: false,
            )

            "speaking" -> ServerMessage.Speaking(
                utterance = obj.long("utterance") ?: return null,
                turn = obj.int("turn") ?: return null,
                text = obj.str("text") ?: return null,
                samples = obj.long("samples") ?: 0L,
            )

            "speak_end" -> ServerMessage.SpeakEnd(obj.long("utterance") ?: return null)
            "interrupted" -> ServerMessage.Interrupted(
                utterance = obj.long("utterance") ?: return null,
                heard = obj.str("heard") ?: "",
            )

            "duck" -> ServerMessage.Duck(obj.bool("on") ?: return null)
            "pause" -> ServerMessage.Pause(
                utterance = obj.long("utterance") ?: return null,
                leaseMs = obj.long("leaseMs") ?: 1500L,
            )

            "resume" -> ServerMessage.Resume(
                utterance = obj.long("utterance") ?: return null,
                drop = obj.bool("drop") ?: false,
            )

            "task" -> ServerMessage.Task(
                id = obj.str("id") ?: return null,
                title = obj.str("title") ?: "",
                status = obj.str("status") ?: "",
                note = obj.strOrNull("note"),
            )

            "approval" -> {
                val reqEl = obj["request"]
                val req = if (reqEl == null || reqEl.toString() == "null") {
                    null
                } else {
                    runCatching { json.decodeFromJsonElement(CallApproval.serializer(), reqEl) }.getOrNull() ?: return null
                }
                ServerMessage.Approval(req)
            }

            "notice" -> ServerMessage.Notice(
                level = obj.str("level") ?: "info",
                text = obj.str("text") ?: return null,
            )

            "metrics" -> {
                val mEl = obj["metrics"] ?: return null
                val metrics = runCatching { json.decodeFromJsonElement(TurnMetrics.serializer(), mEl) }.getOrNull() ?: return null
                ServerMessage.Metrics(metrics)
            }

            "pong" -> ServerMessage.Pong(obj.long("t") ?: return null)
            "error" -> ServerMessage.Error(
                code = obj.str("code") ?: "error",
                message = obj.str("message") ?: "",
            )

            "ended" -> ServerMessage.Ended(obj.str("reason") ?: "")
            else -> null
        }
    }

    private fun JsonObject.str(key: String): String? {
        val el = this[key] ?: return null
        val p = el.jsonPrimitive
        return if (p.isString) p.content else null
    }

    private fun JsonObject.strOrNull(key: String): String? {
        val el = this[key] ?: return null
        if (el.toString() == "null") return null
        val p = el.jsonPrimitive
        return if (p.isString) p.content else null
    }

    private fun JsonObject.int(key: String): Int? = this[key]?.jsonPrimitive?.intOrNull
    private fun JsonObject.long(key: String): Long? = this[key]?.jsonPrimitive?.longOrNull
    private fun JsonObject.bool(key: String): Boolean? = this[key]?.jsonPrimitive?.booleanOrNull
}
