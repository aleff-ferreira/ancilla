package com.ancilla.companion.core.model

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import java.time.Instant
import java.time.OffsetDateTime

@Serializable
enum class MemoryKind {
    fact,
    preference,
    constraint,
    event,
    decision,
    procedure,
    commitment,
    working,
}

@Serializable
enum class Basis {
    explicit,
    observed,
    inferred,
}

@Serializable
enum class Trust {
    user,
    verified,
    unverified,
    untrusted,
}

@Serializable
enum class MemoryStatus {
    active,
    superseded,
    contested,
    pending,
    deleted,
}

@Serializable
enum class ScopeKind {
    global,
    account,
    project,
    thread,
}

@Serializable
data class Scope(
    val kind: ScopeKind = ScopeKind.global,
    val key: String = "",
) {
    fun id(): String = if (kind == ScopeKind.global) "global" else "${kind.name}:$key"

    fun keyString(): String = "${kind.name}:$key"

    companion object {
        val GLOBAL = Scope(ScopeKind.global, "")
    }
}

@Serializable
data class SourceRecord(
    val id: String,
    val kind: String,
    val sessionId: String? = null,
    val itemId: String? = null,
    val turnId: String? = null,
    val excerpt: String,
    val observedAt: Long,
    val trust: Trust = Trust.user,
    val digest: String = "",
)

@Serializable
data class MemoryItem(
    val id: String,
    val assistantId: String = "default",
    val kind: MemoryKind = MemoryKind.fact,
    val scope: Scope = Scope.GLOBAL,
    val status: MemoryStatus = MemoryStatus.active,
    val slot: String? = null,
    val pinned: Boolean = false,
    val text: String,
    val basis: Basis = Basis.explicit,
    val confidence: Double = 1.0,
    val observedAt: Long,
    val validFrom: Long? = null,
    val validTo: Long? = null,
    val dueAt: Long? = null,
    val commitment: String? = null,
    val revalidateAfterMs: Long? = null,
    val lastConfirmedAt: Long = observedAt,
    val supersededBy: String? = null,
    val rev: Int = 1,
    val identifiers: List<String> = emptyList(),
    val digest: String = "",
    val createdAt: Long = observedAt,
    val updatedAt: Long = observedAt,
)

@Serializable
enum class Autonomy {
    ask,
    suggest,
    act,
}

@Serializable
enum class AvatarForm {
    halo,
    optic,
    hologram,
    critter,
    cipher,
}

@Serializable
enum class VoiceArchetype {
    steady,
    warm,
    dry,
    sharp,
    playful,
    formal,
    curious,
    custom,
}

@Serializable
enum class CharacterPresence {
    off,
    tone,
    full,
}

@Serializable
data class FigureSpec(
    val body: String,
    val top: String,
    val eyes: String,
    val mouth: String,
    val mark: String,
    val gear: String,
    val aura: String,
    val finish: String,
    val accent: Int? = null,
    val shade: Int = 0,
)

@Serializable
data class AvatarLook(
    val kind: String = "sigil",
    val id: String? = null,
    val rev: Int? = null,
    val figure: FigureSpec? = null,
)

@Serializable
data class AvatarConfig(
    val form: AvatarForm = AvatarForm.halo,
    val hue: Int = 232,
    val glow: Int = 60,
    val detail: Int = 1,
    val seed: Int = 1,
    val look: AvatarLook = AvatarLook(),
)

@Serializable
data class VoiceCharacterConfig(
    val archetype: VoiceArchetype = VoiceArchetype.steady,
    val warmth: Int = 2,
    val humor: Int = 1,
    val directness: Int = 3,
    val curiosity: Int = 1,
    val formality: Int = 1,
)

@Serializable
data class AssistantCharacter(
    val avatar: AvatarConfig = AvatarConfig(),
    val voice: VoiceCharacterConfig = VoiceCharacterConfig(),
    val callsUser: String = "",
    val quirks: List<String> = emptyList(),
    val presence: CharacterPresence = CharacterPresence.tone,
    val showBond: Boolean = true,
    val setupAt: Long? = null,
)

@Serializable
data class AssistantModelPreference(
    val providerId: String? = null,
    val accountId: String? = null,
    val modelId: String? = null,
)

@Serializable
data class CommunicationConfig(
    val verbosity: String = "balanced",
    val tone: String = "plain",
    val language: String = "",
    val notes: String = "",
)

@Serializable
data class AssistantPolicy(
    val allowReadOnly: Boolean = true,
    val allowProjectWrites: Boolean = false,
    val maxConcurrent: Int = 3,
    val maxTurnsPerTask: Int = 12,
    val maxMinutesPerTask: Int = 30,
    val maxTasksPerDay: Int = 10,
)

@Serializable
data class AssistantProfile(
    val id: String = "default",
    val enabled: Boolean = false,
    val name: String = "Ancilla",
    val persona: String = "",
    val character: AssistantCharacter = AssistantCharacter(),
    val communication: CommunicationConfig = CommunicationConfig(),
    val model: AssistantModelPreference = AssistantModelPreference(),
    val autonomy: Autonomy = Autonomy.ask,
    val policy: AssistantPolicy = AssistantPolicy(),
    val capturePaused: Boolean = false,
    val contextBudgetTokens: Int = 900,
    val updatedAt: Long = 0L,
)

@Serializable
data class Goal(
    val id: String,
    val text: String,
    val priority: Int = 0,
    val status: String = "active",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class UserModelBlock(
    val blockKey: String,
    val title: String,
    val content: String = "",
    val pinned: Boolean = false,
    val confidence: Double = 0.5,
    val observationCount: Int = 0,
    val sessionCount: Int = 0,
    val updatedAt: Long = 0L,
)

data class RetrievalQuery(
    val text: String,
    val scopes: List<Scope>,
    val now: Long,
    val budgetTokens: Int,
    val history: Boolean = false,
    val asOf: Long? = null,
    val limit: Int? = null,
)

data class RetrievedMemory(
    val item: MemoryItem,
    val score: Double,
    val why: List<String>,
    val stale: Boolean,
)

data class AssembledContext(
    val text: String,
    val memories: List<RetrievedMemory>,
    val tokens: Int,
    val noEvidence: Boolean,
    val omitted: List<String>,
)

@Serializable
data class ConversationMeta(
    val id: String,
    val title: String = "",
    val project: String? = null,
    val museSession: String? = null,
    val startedAt: Long = 0L,
    val updatedAt: Long = 0L,
    val turns: Int = 0,
    val deleted: Boolean = false,
)

@Serializable
data class UtteranceRecord(
    val id: Long = 0L,
    val conversationId: String,
    val turn: Int,
    val role: String,
    val source: String,
    val text: String,
    val heard: String? = null,
    val interrupted: Int = 0,
    val at: Long,
    val clientTurnId: String? = null,
    val deviceId: String? = null,
    val parentServerSeq: Long? = null,
    val serverSeq: Long? = null,
    val originAt: Long? = null,
    val pendingSync: Boolean = false,
    val deletedAt: Long? = null,
)

@Serializable
data class SessionSummary(
    val id: String = "",
    val sessionId: String? = null,
    val title: String = "",
    val project: String? = null,
    val cwd: String? = null,
    val providerId: String? = null,
    val status: String = "idle",
    val settled: Boolean? = null,
    @Serializable(with = FlexibleEpochMillisSerializer::class)
    val createdAt: Long = 0L,
    @Serializable(with = FlexibleEpochMillisSerializer::class)
    val updatedAt: Long = 0L,
    @Serializable(with = FlexibleEpochMillisSerializer::class)
    val activityAt: Long = 0L,
    @Serializable(with = FlexibleNullableEpochMillisSerializer::class)
    val settledAt: Long? = null,
    @Serializable(with = FlexibleNullableEpochMillisSerializer::class)
    val unsettledAt: Long? = null,
    val lastSeq: Long = 0L,
) {
    fun resolvedId(): String = id.ifBlank { sessionId.orEmpty() }
    fun resolvedProject(): String? = project ?: cwd
    fun resolvedUpdatedAt(): Long = if (updatedAt > 0L) updatedAt else activityAt
    fun resolvedStatus(): String = if (status != "idle") status else if (settled == false) "running" else "idle"
}

@OptIn(ExperimentalSerializationApi::class)
object FlexibleNullableEpochMillisSerializer : KSerializer<Long?> {
    private val delegate = FlexibleEpochMillisSerializer.nullable
    override val descriptor: SerialDescriptor = delegate.descriptor
    override fun serialize(encoder: Encoder, value: Long?) = delegate.serialize(encoder, value)
    override fun deserialize(decoder: Decoder): Long? = delegate.deserialize(decoder)
}

object FlexibleEpochMillisSerializer : KSerializer<Long> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("FlexibleEpochMillis", PrimitiveKind.STRING)

    override fun serialize(encoder: Encoder, value: Long) {
        encoder.encodeLong(value)
    }

    override fun deserialize(decoder: Decoder): Long {
        val jsonDecoder = decoder as? JsonDecoder ?: return decoder.decodeLong()
        val element = jsonDecoder.decodeJsonElement()
        if (element is JsonNull) return 0L
        val prim = element as? JsonPrimitive ?: return 0L
        prim.longOrNull?.let { return it }
        if (prim.isString) {
            val raw = prim.content.trim()
            if (raw.isEmpty()) return 0L
            raw.toLongOrNull()?.let { return it }
            return try {
                Instant.parse(raw).toEpochMilli()
            } catch (_: Throwable) {
                try {
                    OffsetDateTime.parse(raw).toInstant().toEpochMilli()
                } catch (_: Throwable) {
                    0L
                }
            }
        }
        return prim.doubleOrNull?.toLong() ?: 0L
    }
}

@Serializable
data class SessionEventDelta(
    val rowid: Long? = null,
    val sessionId: String,
    val seq: Long,
    val method: String,
    val params: JsonElement? = null,
    val paramsJson: String = "{}",
    @Serializable(with = FlexibleEpochMillisSerializer::class)
    val at: Long = 0L,
) {
    fun resolvedParamsJson(): String {
        val p = params
        return if (p != null && p !is JsonNull) {
            CompanionJson.encodeToString(JsonElement.serializer(), p)
        } else {
            paramsJson
        }
    }
}
