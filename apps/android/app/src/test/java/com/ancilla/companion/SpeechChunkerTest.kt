package com.ancilla.companion

import com.ancilla.companion.core.voice.SpeechChunker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechChunkerTest {

    @Test
    fun stripsSplitThinkTagsAndCodeFencesWhileChunkingEarly() {
        val chunker = SpeechChunker(lang = { "en" })
        val out = mutableListOf<String>()
        val deltas = listOf(
            "<thi",
            "nk>internal reasoning here</th",
            "ink>Hello! Here is the answer. ",
            "Dr. Smith checked 3.5 meters today. ",
            "```kotlin\nprintln(1)\n```",
            " Done.",
        )
        for (d in deltas) {
            out += chunker.push(d)
        }
        out += chunker.flush()

        val joined = out.joinToString(" ")
        assertFalse(joined.contains("internal reasoning"))
        assertFalse(joined.contains("println"))
        assertTrue(joined.contains("Hello!"))
        assertTrue(joined.contains("Dr. Smith checked 3.5 meters today."))
        assertTrue(joined.endsWith("Done."))
        assertTrue(chunker.hasVisual)
    }

    @Test
    fun stripThinkTagsRemovesUnclosedBlock() {
        val cleaned = SpeechChunker.stripThinkTags("<think>hidden</think>Visible reply.<think>dangling")
        assertEquals("Visible reply.", cleaned)
    }
}
