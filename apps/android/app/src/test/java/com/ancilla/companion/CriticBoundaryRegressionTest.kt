package com.ancilla.companion

import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionOrchestratorRunsResponse
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorRunNormalizer
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.core.voice.AudioSpectrumAnalyzer
import com.ancilla.companion.ui.runs.computeLiveFlowLayout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CriticBoundaryRegressionTest {

    @Test
    fun `AudioSpectrumAnalyzer handles silent, clipped, NaN, short, and non-standard sample rate buffers`() {
        val silentPcm = ShortArray(512)
        val silentBands = AudioSpectrumAnalyzer.compute8BandFromPcm16(silentPcm, sampleRate = 16_000)
        assertEquals(AudioSpectrumAnalyzer.BAND_COUNT, silentBands.size)
        assertTrue("Silent PCM must produce exact 0f bands", silentBands.all { it == 0f })

        assertTrue(AudioSpectrumAnalyzer.compute8BandFromPcm16(ShortArray(10), 16_000).all { it == 0f })
        assertTrue(AudioSpectrumAnalyzer.compute8BandFromPcm16(ShortArray(0), 16_000).all { it == 0f })
        assertTrue(AudioSpectrumAnalyzer.compute8BandFromPcm16(ShortArray(64), 16_000, offset = -1).all { it == 0f })
        assertTrue(AudioSpectrumAnalyzer.compute8BandFromPcm16(ShortArray(64), 16_000, offset = 64).all { it == 0f })
        assertTrue(AudioSpectrumAnalyzer.compute8BandFromPcm16(ShortArray(64), sampleRate = 0).all { it == 0f })

        val clipped = ShortArray(512) { idx -> if (idx % 2 == 0) Short.MAX_VALUE else Short.MIN_VALUE }
        val clippedBands = AudioSpectrumAnalyzer.compute8BandFromPcm16(clipped, sampleRate = 16_000)
        assertTrue(clippedBands.all { it.isFinite() && it in 0f..1f })
        assertTrue("Clipped alternating signal must produce non-zero high-band energy", clippedBands.any { it > 0f })

        val nanFloat = FloatArray(256) { idx ->
            when (idx % 4) {
                0 -> Float.NaN
                1 -> Float.POSITIVE_INFINITY
                2 -> Float.NEGATIVE_INFINITY
                else -> 0.5f
            }
        }
        val nanBands = AudioSpectrumAnalyzer.compute8BandFromFloat(nanFloat, sampleRate = 16_000)
        assertTrue("NaN/Inf samples must still produce finite [0, 1] bands", nanBands.all { it.isFinite() && it in 0f..1f })

        val allNan = FloatArray(64) { Float.NaN }
        assertTrue(AudioSpectrumAnalyzer.compute8BandFromFloat(allNan, 16_000).all { it == 0f })

        val tone = FloatArray(512) { idx -> kotlin.math.sin(2.0 * Math.PI * 440.0 * idx / 48_000.0).toFloat() * 0.6f }
        for (sr in intArrayOf(1, 100, 8_000, 22_050, 44_100, 48_000, 96_000)) {
            val bands = AudioSpectrumAnalyzer.compute8BandFromFloat(tone, sampleRate = sr)
            assertTrue("Sample rate $sr must produce finite [0,1] bands", bands.all { it.isFinite() && it in 0f..1f })
        }
    }

    @Test
    fun `OrchestratorRunNormalizer fromSseJson handles missing new fields and malformed partial JSON safely`() {
        assertNull(OrchestratorRunNormalizer.fromSseJson(buildJsonObject { put("status", "running") }))

        val minimal = OrchestratorRunNormalizer.fromSseJson(
            buildJsonObject { put("runId", "run-min-1") },
            fallbackSessionId = "sess-fallback",
        )
        assertNotNull(minimal)
        assertEquals("run-min-1", minimal!!.runId)
        assertEquals("sess-fallback", minimal.sessionId)
        assertEquals(emptyList<OrchestratorWaveSummary>(), minimal.waves)
        assertNull(minimal.claimPool)
        assertTrue(minimal.hypotheses.isEmpty())
        assertNull(minimal.synthesisCoherence)
    }

    @Test
    fun `CompanionOrchestratorRunsResponse and fromSseJson preserve fractional blastRadius from server`() {
        val httpJson = """
            {
              "runs": [
                {
                  "runId": "run-blast-1",
                  "sessionId": "s1",
                  "status": "completed",
                  "phase": "done",
                  "prompt": "test",
                  "wave": 1,
                  "maxWaves": 2,
                  "topologyName": "Mesh",
                  "strategy": "repair-aware",
                  "lead": { "displayLabel": "Lead", "providerId": "api", "locality": "cloud" },
                  "executors": [],
                  "waves": [],
                  "synergiesTriggered": [],
                  "resilience": {
                    "stateEpoch": 2,
                    "activeRegime": "coordinated-team",
                    "validUnderLatestState": true,
                    "recoveryCount": 1,
                    "hedgeDriftSuspended": false,
                    "recoveryDecisions": [
                      {
                        "epoch": 2,
                        "action": "local-repair",
                        "blastRadius": 0.25,
                        "rationale": "Partial repair",
                        "timestamp": "2026-12-19T00:00:00Z"
                      }
                    ]
                  },
                  "createdAt": "2026-12-19T00:00:00Z"
                }
              ]
            }
        """.trimIndent()

        val sseRunObj = CompanionJson.parseToJsonElement(httpJson).jsonObject["runs"]!!.jsonArray[0] as JsonObject
        val sseNormalized = OrchestratorRunNormalizer.fromSseJson(sseRunObj)
        assertNotNull(sseNormalized)
        val sseDec = sseNormalized!!.resilience?.recoveryDecisions?.firstOrNull()
        assertNotNull(sseDec)
        assertEquals(0.25, sseDec!!.blastRadius.toDouble(), 0.001)

        val decoded = CompanionJson.decodeFromString(CompanionOrchestratorRunsResponse.serializer(), httpJson)
        assertEquals(1, decoded.runs.size)
        val dec = decoded.runs.first().resilience?.recoveryDecisions?.firstOrNull()
        assertNotNull(dec)
        assertEquals(0.25, dec!!.blastRadius.toDouble(), 0.001)
    }

    @Test
    fun `computeLiveFlowLayout preserves strictly forward edges even if dependsOnArtifacts references same-wave artifact`() {
        val run = OrchestratorRunSummary(
            runId = "r-same-wave",
            status = "running",
            phase = "executing",
            wave = 2,
            maxWaves = 2,
            executors = listOf(
                OrchestratorExecutorSummary("k1", "EX-1", "Model 1"),
                OrchestratorExecutorSummary("k2", "EX-2", "Model 2"),
            ),
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "dispatch",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("w1-1", "EX-1", status = "completed", artifactId = "art-w1"),
                    ),
                ),
                OrchestratorWaveSummary(
                    wave = 2,
                    kind = "refine",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("w2-1", "EX-1", status = "completed", artifactId = "art-w2a", dependsOnArtifacts = listOf("art-w1")),
                        OrchestratorDispatchSummary("w2-2", "EX-2", status = "running", artifactId = "art-w2b", dependsOnArtifacts = listOf("art-w2a")),
                    ),
                ),
            ),
        )
        val layout = computeLiveFlowLayout(run, widthPx = 640f)
        assertTrue("All edges must move strictly forward (end.x > start.x)", layout.edges.all { it.end.x > it.start.x })
    }
}
