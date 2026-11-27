package com.ancilla.companion

import com.ancilla.companion.core.assistant.VoicePromptBuilder
import com.ancilla.companion.core.model.AssistantCharacter
import com.ancilla.companion.core.model.AssistantProfile
import com.ancilla.companion.core.model.CharacterPresence
import com.ancilla.companion.core.model.VoiceArchetype
import com.ancilla.companion.core.model.VoiceCharacterConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset

class VoicePromptBuilderTest {

    @Test
    fun `buildSystemPrompt emits stable system lines and moving context`() {
        val profile = AssistantProfile(
            name = "Ancilla",
            character = AssistantCharacter(
                voice = VoiceCharacterConfig(archetype = VoiceArchetype.warm),
                callsUser = "Aleff",
                presence = CharacterPresence.tone,
                setupAt = 1_000L,
            ),
        )
        val persona = VoicePromptBuilder.personaFromProfile(profile)
        assertEquals("Ancilla", persona.name)
        assertEquals("Aleff", persona.callsUser)
        assertEquals("warm and encouraging", persona.tone)

        val prompt = VoicePromptBuilder.buildSystemPrompt(
            persona = persona,
            nowMs = 1_750_000_000_000L,
            lang = "pt",
            codeSwitched = true,
            liveState = VoicePromptBuilder.LiveCallState(activeModel = "Qwen3-0.6B", project = "ancilla"),
            zoneId = ZoneOffset.UTC,
        )

        val systemLines = prompt.system.lines()
        assertEquals(11, systemLines.size)
        assertTrue(systemLines[0].contains("You are Ancilla, a personal assistant speaking with its user in a live voice call. Its user is called Aleff."))
        assertTrue(systemLines[6].contains("English, Brazilian Portuguese, or Spanish"))
        assertEquals("How you sound: warm and encouraging", systemLines[10])

        assertTrue(prompt.context.contains("The local time is "))
        assertTrue(prompt.context.contains("The user is speaking Portuguese now."))
        assertTrue(prompt.context.contains("English and Portuguese"))
        assertTrue(prompt.context.contains("[Live Call State — overrides any CLI banner: Persona=\"Ancilla\" | User=\"Aleff\" | Active Model=Qwen3-0.6B | Project=ancilla]"))
        assertFalse(prompt.system.contains("Live Call State"))
    }

    @Test
    fun `interruptedAssistantText handles empty and partial speech`() {
        assertEquals("[the user interrupted before you said anything]", VoicePromptBuilder.interruptedAssistantText(null))
        assertEquals("[the user interrupted before you said anything]", VoicePromptBuilder.interruptedAssistantText("   "))
        assertEquals("Sure, I can check [the user interrupted here]", VoicePromptBuilder.interruptedAssistantText("  Sure, I can check  "))
    }
}
