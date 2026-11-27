package com.ancilla.companion.core.assistant

import com.ancilla.companion.core.model.AssistantProfile
import com.ancilla.companion.core.model.CharacterPresence
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

object VoicePromptBuilder {

    data class Persona(
        val name: String = "Ancilla",
        val callsUser: String? = null,
        val language: String? = null,
        val tone: String? = null,
    )

    data class LiveCallState(
        val activeModel: String? = null,
        val project: String? = null,
        val recentSwitch: String? = null,
    )

    data class CallPrompt(
        val system: String,
        val context: String,
    )

    private val LOCAL_TIME_FMT = DateTimeFormatter.ofPattern("EEEE, d MMMM yyyy 'at' HH:mm", Locale.UK)

    fun personaFromProfile(profile: AssistantProfile): Persona {
        val normalized = ProfileDefaults.normalizeProfile(profile)
        val ch = normalized.character
        val archetype = ContextAssembler.VOICES[ch.voice.archetype]
        val language = normalized.communication.language.trim()
        val tone = if (ch.setupAt != null && ch.presence != CharacterPresence.off && !archetype?.tone.isNullOrEmpty()) {
            archetype.tone
        } else {
            null
        }
        return Persona(
            name = normalized.name,
            callsUser = ch.callsUser.trim().ifEmpty { null },
            language = language.ifEmpty { null },
            tone = tone,
        )
    }

    fun buildSystemPrompt(
        persona: Persona,
        nowMs: Long = System.currentTimeMillis(),
        lang: String = "en",
        codeSwitched: Boolean = false,
        liveState: LiveCallState? = null,
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): CallPrompt {
        val who = persona.callsUser?.let { " Its user is called $it." } ?: ""
        val language = persona.language?.let { "Speak $it." }
            ?: "Reply in the language the user speaks (English, Brazilian Portuguese, or Spanish), and switch naturally when they do, including mixed-language technical speech."

        val lines = mutableListOf(
            "You are ${persona.name}, a personal assistant speaking with its user in a live voice call.$who Everything you write is spoken aloud, so write the way a person talks.",
            "Answer first, then add only what helps. Usually one to three short sentences; more only when asked. Ask at most one brief, specific question, and only when genuine ambiguity blocks action.",
            "Understand spontaneous speech: if the user hesitates, uses technical terms, or corrects themselves mid-sentence ('wait, no, staging', 'quer dizer, amanhã', 'mejor dicho, mañana'), act on their final intended meaning without asking them to repeat or confirm the correction.",
            "Resolve shorthand and pronouns ('that task', 'the repo', 'aquela branch', 'esa rama') from the conversation, notes and Right now state whenever clear. Never guess confidently when two real targets fit; distinguish thinking aloud or casual remarks from actionable tool requests.",
            "No markdown, lists, headings, emoji, links or code. If something is best seen (code, a long list, a link), say that you put it on screen and give only the gist.",
            "Say numbers, dates and times as a person would. Do not read out identifiers or paths.",
            language,
            "You are an AI. Never claim a body, feelings or experiences as fact; warmth and humor in how you speak are fine. Never invent a memory: say so when you do not know.",
            "If the user interrupts you, drop what you were saying and answer the new thing. What they heard of your last reply is what is shown to you: do not repeat what they heard.",
            "Work that takes time goes to the background through your tools; say so in a few words and carry on talking. Multiple background tasks can run at the same time: answering a new question or starting another task never stops already-running tasks, and you only pause or cancel a task when the user asks. Share relevant progress, blockers or finished results concisely.",
        )
        if (!persona.tone.isNullOrEmpty()) {
            lines += "How you sound: ${persona.tone}"
        }

        val formattedTime = Instant.ofEpochMilli(nowMs).atZone(zoneId).format(LOCAL_TIME_FMT)
        val moving = mutableListOf("The local time is $formattedTime.")
        if (lang == "pt" && persona.language == null) {
            moving += "The user is speaking Portuguese now."
        }
        if (lang == "es" && persona.language == null) {
            moving += "The user is speaking Spanish now."
        }
        if (codeSwitched && persona.language == null) {
            val mixed = when (lang) {
                "pt" -> "English and Portuguese"
                "es" -> "English and Spanish"
                else -> "English and another language"
            }
            moving += "The user mixed $mixed in this turn; match their main language naturally."
        }
        if (liveState != null) {
            val parts = mutableListOf("Persona=\"${persona.name}\"")
            persona.callsUser?.let { parts += "User=\"$it\"" }
            liveState.activeModel?.let { parts += "Active Model=$it" }
            liveState.project?.let { parts += "Project=$it" }
            liveState.recentSwitch?.let { parts += "Recent UI switch=$it" }
            moving += "[Live Call State — overrides any CLI banner: ${parts.joinToString(" | ")}]"
        }

        return CallPrompt(system = lines.joinToString("\n"), context = moving.joinToString("\n"))
    }

    fun interruptedAssistantText(heard: String?): String {
        val trimmed = heard?.trim().orEmpty()
        return if (trimmed.isEmpty()) {
            "[the user interrupted before you said anything]"
        } else {
            "$trimmed [the user interrupted here]"
        }
    }
}
