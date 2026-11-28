package com.ancilla.companion

import com.ancilla.companion.ui.VoiceLevelSmoother
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.theme.AncillaPalette
import com.ancilla.companion.ui.theme.orbColorsForHue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UiThemeAndFormattersTest {

    @Test
    fun `orbColorsForHue maps default desktop hue 232 to signature cyan-indigo`() {
        val defaultColors = orbColorsForHue(232, glow = 60)
        assertEquals(AncillaPalette.LuminousCyan, defaultColors.orbCore)
        assertEquals(AncillaPalette.ElectricIndigo, defaultColors.orbHalo)
        assertEquals(0.6f, defaultColors.glowIntensity, 0.001f)
    }

    @Test
    fun `orbColorsForHue handles negative and wrapped hues cleanly`() {
        val wrapped = orbColorsForHue(hue = -40, glow = 150)
        val positive = orbColorsForHue(hue = 320, glow = 100)
        assertEquals(positive.orbCore, wrapped.orbCore)
        assertEquals(1.0f, wrapped.glowIntensity, 0.001f)
    }

    @Test
    fun `VoiceLevelSmoother clamps RMS and enforces speaking floor`() {
        assertEquals(0f, VoiceLevelSmoother.normalizeRms(0f, speaking = false), 0.001f)
        assertEquals(0.18f, VoiceLevelSmoother.normalizeRms(0f, speaking = true), 0.001f)
        assertEquals(1.0f, VoiceLevelSmoother.normalizeRms(5f, speaking = true), 0.001f)

        val attack = VoiceLevelSmoother.smoothStep(0f, 1f)
        val decay = VoiceLevelSmoother.smoothStep(1f, 0f)
        assertTrue("Attack should rise faster than decay drops", attack > (1f - decay))
    }

    @Test
    fun `VoiceLevelSmoother guards NaN and Infinity without poisoning state`() {
        val nonFinite = listOf(Float.NaN, Float.POSITIVE_INFINITY, Float.NEGATIVE_INFINITY)
        for (bad in nonFinite) {
            assertEquals(0f, VoiceLevelSmoother.normalizeRms(bad, speaking = false), 0.0001f)
            assertEquals(0f, VoiceLevelSmoother.normalizeRms(bad, speaking = true), 0.0001f)
            assertEquals(0f, VoiceLevelSmoother.smoothStep(bad, 0f), 0.0001f)
            assertEquals(0f, VoiceLevelSmoother.smoothStep(bad, bad), 0.0001f)

            val fromHalf = VoiceLevelSmoother.smoothStep(0.5f, bad)
            assertTrue("smoothStep(0.5f, $bad) must be finite", fromHalf.isFinite())
            assertEquals(0.40f, fromHalf, 0.001f)

            val toHalf = VoiceLevelSmoother.smoothStep(bad, 0.5f)
            assertTrue("smoothStep($bad, 0.5f) must be finite", toHalf.isFinite())
            assertEquals(0.29f, toHalf, 0.001f)
        }
    }

    @Test
    fun `pcm16LeRms handles empty and peak signals accurately`() {
        assertEquals(0f, VoiceLevelSmoother.pcm16LeRms(ByteArray(0)), 0.001f)
        // Little-endian 16384 (~0.5 amplitude)
        val pcm = byteArrayOf(0x00, 0x40, 0x00, 0x40)
        assertEquals(0.5f, VoiceLevelSmoother.pcm16LeRms(pcm), 0.01f)
    }

    @Test
    fun `AncillaFormatters formats bytes, relative times, and thread titles cleanly`() {
        assertEquals("0 B", AncillaFormatters.formatBytes(0L))
        assertEquals("512 KB", AncillaFormatters.formatBytes(512L * 1024L))
        assertEquals("73.0 MB", AncillaFormatters.formatBytes(73L * 1024L * 1024L))
        assertEquals("2.50 GB", AncillaFormatters.formatBytes((2.5 * 1024 * 1024 * 1024).toLong()))

        val now = 1_764_200_000_000L
        assertEquals("Just now", AncillaFormatters.formatRelativeTime(now - 20_000L, now))
        assertEquals("5m ago", AncillaFormatters.formatRelativeTime(now - 5 * 60_000L, now))
        assertEquals("3h ago", AncillaFormatters.formatRelativeTime(now - 3 * 3_600_000L, now))
        assertEquals("Yesterday", AncillaFormatters.formatRelativeTime(now - 26 * 3_600_000L, now))

        assertEquals("Main Conversation", AncillaFormatters.humanConversationTitle("default", ""))
        assertEquals("Thread 135f8c51", AncillaFormatters.humanConversationTitle("cv_135f8c51f7c6", ""))
        assertEquals("Coffee Notes", AncillaFormatters.humanConversationTitle("cv_135f8c51", "Coffee Notes"))
    }
}
