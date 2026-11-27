package com.ancilla.companion

import com.ancilla.companion.core.voice.PreSpeechRingBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class PreSpeechRingBufferTest {

    @Test
    fun ringBufferPreserves800MsPreRollAcrossWrapAround() {
        val ring = PreSpeechRingBuffer(capacitySamples = 16_000)
        // Push 25,600 samples (50 frames of 512) so circular wrap-around occurs.
        for (frameIdx in 0 until 50) {
            val frame = ShortArray(512) { s -> ((frameIdx * 512 + s) % 30_000).toShort() }
            ring.push(frame)
        }
        assertEquals(25_600L, ring.totalSamplesWritten())

        val last800Ms = ring.readLastMs(800, sampleRate = 16_000)
        assertEquals(12_800, last800Ms.size)
        assertEquals((12_800 % 30_000).toShort(), last800Ms.first())
        assertEquals((25_599 % 30_000).toShort(), last800Ms.last())

        // Requesting older than capacity clamps cleanly to earliest retained sample (9,600).
        val clamped = ring.readSince(0L)
        assertEquals(16_000, clamped.size)
        assertEquals((9_600 % 30_000).toShort(), clamped.first())

        val empty = ring.readSince(25_600L)
        assertArrayEquals(ShortArray(0), empty)
    }
}
