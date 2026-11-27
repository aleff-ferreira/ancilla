package com.ancilla.companion.core.assistant

import com.ancilla.companion.core.model.AssistantCharacter
import com.ancilla.companion.core.model.AssistantModelPreference
import com.ancilla.companion.core.model.AssistantPolicy
import com.ancilla.companion.core.model.AssistantProfile
import com.ancilla.companion.core.model.Autonomy
import com.ancilla.companion.core.model.AvatarConfig
import com.ancilla.companion.core.model.AvatarForm
import com.ancilla.companion.core.model.AvatarLook
import com.ancilla.companion.core.model.CharacterPresence
import com.ancilla.companion.core.model.CommunicationConfig
import com.ancilla.companion.core.model.VoiceArchetype
import com.ancilla.companion.core.model.VoiceCharacterConfig

object ProfileDefaults {
    const val ASSISTANT_ID = "default"
    const val MAX_QUIRKS = 4
    const val MAX_QUIRK = 80

    private val CONTROL_RE = Regex("""[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]""")
    private val ALLOWED_VERBOSITY = setOf("concise", "balanced", "detailed")
    private val ALLOWED_TONES = setOf("plain", "warm", "formal")

    val DEFAULT_CHARACTER = AssistantCharacter(
        avatar = AvatarConfig(
            form = AvatarForm.halo,
            hue = 232,
            glow = 60,
            detail = 1,
            seed = 1,
            look = AvatarLook(kind = "sigil"),
        ),
        voice = VoiceCharacterConfig(
            archetype = VoiceArchetype.steady,
            warmth = 2,
            humor = 1,
            directness = 3,
            curiosity = 1,
            formality = 1,
        ),
        callsUser = "",
        quirks = emptyList(),
        presence = CharacterPresence.tone,
        showBond = true,
        setupAt = null,
    )

    val DEFAULT_MODEL_PREFERENCE = AssistantModelPreference(
        providerId = null,
        accountId = null,
        modelId = null,
    )

    val DEFAULT_PROFILE = AssistantProfile(
        id = ASSISTANT_ID,
        enabled = false,
        name = "Ancilla",
        persona = "",
        character = DEFAULT_CHARACTER,
        communication = CommunicationConfig(
            verbosity = "balanced",
            tone = "plain",
            language = "",
            notes = "",
        ),
        model = DEFAULT_MODEL_PREFERENCE,
        autonomy = Autonomy.ask,
        policy = AssistantPolicy(
            allowReadOnly = true,
            allowProjectWrites = false,
            maxConcurrent = 3,
            maxTurnsPerTask = 12,
            maxMinutesPerTask = 30,
            maxTasksPerDay = 10,
        ),
        capturePaused = false,
        contextBudgetTokens = 900,
        updatedAt = 0L,
    )

    fun normalizeCharacter(raw: AssistantCharacter?): AssistantCharacter {
        val ch = raw ?: return DEFAULT_CHARACTER
        val d = DEFAULT_CHARACTER
        val cleanQuirks = ch.quirks
            .map { it.replace(CONTROL_RE, "").trim().take(MAX_QUIRK) }
            .filter { it.isNotEmpty() }
            .take(MAX_QUIRKS)
        return AssistantCharacter(
            avatar = AvatarConfig(
                form = ch.avatar.form,
                hue = ch.avatar.hue.coerceIn(0, 359),
                glow = ch.avatar.glow.coerceIn(0, 100),
                detail = ch.avatar.detail.coerceIn(0, 3),
                seed = ch.avatar.seed.coerceIn(0, 2_147_483_647),
                look = ch.avatar.look,
            ),
            voice = VoiceCharacterConfig(
                archetype = ch.voice.archetype,
                warmth = ch.voice.warmth.coerceIn(0, 4),
                humor = ch.voice.humor.coerceIn(0, 4),
                directness = ch.voice.directness.coerceIn(0, 4),
                curiosity = ch.voice.curiosity.coerceIn(0, 4),
                formality = ch.voice.formality.coerceIn(0, 4),
            ),
            callsUser = ch.callsUser.take(40).replace(CONTROL_RE, "").trim(),
            quirks = cleanQuirks,
            presence = ch.presence,
            showBond = ch.showBond,
            setupAt = ch.setupAt?.takeIf { it > 0L },
        )
    }

    fun normalizeProfile(raw: AssistantProfile?): AssistantProfile {
        val p = raw ?: return DEFAULT_PROFILE
        val d = DEFAULT_PROFILE
        val name = p.name.take(60).trim().ifEmpty { d.name }
        val comm = CommunicationConfig(
            verbosity = if (p.communication.verbosity in ALLOWED_VERBOSITY) p.communication.verbosity else d.communication.verbosity,
            tone = if (p.communication.tone in ALLOWED_TONES) p.communication.tone else d.communication.tone,
            language = p.communication.language.take(40),
            notes = p.communication.notes.take(600),
        )
        val pol = AssistantPolicy(
            allowReadOnly = p.policy.allowReadOnly,
            allowProjectWrites = p.policy.allowProjectWrites,
            maxConcurrent = p.policy.maxConcurrent.coerceIn(1, 8),
            maxTurnsPerTask = p.policy.maxTurnsPerTask.coerceIn(1, 50),
            maxMinutesPerTask = p.policy.maxMinutesPerTask.coerceIn(1, 240),
            maxTasksPerDay = p.policy.maxTasksPerDay.coerceIn(1, 100),
        )
        return AssistantProfile(
            id = ASSISTANT_ID,
            enabled = p.enabled,
            name = name,
            persona = p.persona.take(1000),
            character = normalizeCharacter(p.character),
            communication = comm,
            model = p.model,
            autonomy = p.autonomy,
            policy = pol,
            capturePaused = p.capturePaused,
            contextBudgetTokens = p.contextBudgetTokens.coerceIn(300, 4000),
            updatedAt = p.updatedAt.coerceAtLeast(0L),
        )
    }
}
