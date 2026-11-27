package com.ancilla.companion

import com.ancilla.companion.core.voice.SpokenLedger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SpokenLedgerTest {

    @Test
    fun ledgerTracksMultiSegmentAndPartialSentenceHeardOffset() {
        val ledger = SpokenLedger()
        ledger.add("First sentence is complete.", 16_000L)
        ledger.add("Second sentence has many trailing words here.", 32_000L)

        val full = ledger.heard(48_000L)
        assertTrue(full.complete)
        assertEquals(2, full.segments)
        assertEquals("First sentence is complete. Second sentence has many trailing words here.", full.text)

        val mid = ledger.heard(28_000L)
        assertFalse(mid.complete)
        assertEquals(1, mid.segments)
        assertTrue(mid.text.startsWith("First sentence is complete."))
        assertTrue(mid.text.length < full.text.length)

        val none = ledger.heard(0L)
        assertFalse(none.complete)
        assertEquals("", none.text)
    }

    @Test
    fun wordsHeardNeverIncludesPartialWordPastFraction() {
        val sentence = "Alpha, beta gamma delta."
        val zero = SpokenLedger.wordsHeard(sentence, 0.0)
        val mid = SpokenLedger.wordsHeard(sentence, 0.45)
        val all = SpokenLedger.wordsHeard(sentence, 1.0)

        assertEquals("", zero)
        assertTrue(mid.isNotEmpty())
        assertTrue(sentence.startsWith(mid))
        assertEquals(sentence, all)
    }
}
