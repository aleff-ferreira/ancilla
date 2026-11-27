package com.ancilla.companion

import com.ancilla.companion.core.voice.AncillaVoiceMetrics
import com.ancilla.companion.core.voice.VoiceLatencyMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AncillaVoiceMetricsTest {

    @Test
    fun tracksSeparateOfflineAndConnectedMediansAndBargeIns() {
        val metrics = AncillaVoiceMetrics()

        metrics.markEndOfSpeech(VoiceLatencyMode.OFFLINE, eosMs = 1_000L)
        assertEquals(200L, metrics.markFirstAudio(VoiceLatencyMode.OFFLINE, firstAudioMs = 1_200L))
        // Duplicate first audio call for same turn is ignored.
        assertNull(metrics.markFirstAudio(VoiceLatencyMode.OFFLINE, firstAudioMs = 1_500L))

        metrics.markEndOfSpeech(VoiceLatencyMode.OFFLINE, eosMs = 2_000L)
        assertEquals(400L, metrics.markFirstAudio(VoiceLatencyMode.OFFLINE, firstAudioMs = 2_400L))

        metrics.markEndOfSpeech(VoiceLatencyMode.OFFLINE, eosMs = 3_000L)
        assertEquals(300L, metrics.markFirstAudio(VoiceLatencyMode.OFFLINE, firstAudioMs = 3_300L))

        metrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_WS, eosMs = 4_000L)
        assertEquals(150L, metrics.markFirstAudio(VoiceLatencyMode.CONNECTED_WS, firstAudioMs = 4_150L))

        metrics.markBargeIn(VoiceLatencyMode.OFFLINE, heardChars = 42, atMs = 5_000L)

        val snap = metrics.snapshot.value
        assertEquals(300L, snap.offlineLastMs)
        assertEquals(300L, snap.offlineMedianMs)
        assertEquals(3, snap.offlineTurnCount)
        assertEquals(150L, snap.connectedLastMs)
        assertEquals(150L, snap.connectedMedianMs)
        assertEquals(1, snap.connectedTurnCount)
        assertEquals(1, snap.bargeInCount)
        assertEquals(42, snap.lastHeardOffsetChars)
    }
}
