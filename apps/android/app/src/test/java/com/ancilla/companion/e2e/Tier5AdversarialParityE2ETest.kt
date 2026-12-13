package com.ancilla.companion.e2e

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.sp
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.FleetHardwareSummaryView
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorRunNormalizer
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.ui.call.clampOutgoingTurnText
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.RollingDigitsPolicy
import com.ancilla.companion.ui.components.resolveSafeLineHeightSp
import com.ancilla.companion.ui.pairing.canSubmitJsonPairing
import com.ancilla.companion.ui.pairing.canSubmitManualPairing
import com.ancilla.companion.ui.pairing.normalizePairCodeInput
import com.ancilla.companion.ui.runs.FlowEdgeState
import com.ancilla.companion.ui.runs.PhaseCapsuleState
import com.ancilla.companion.ui.runs.buildPhaseRailItems
import com.ancilla.companion.ui.runs.buildRunKpiCells
import com.ancilla.companion.ui.runs.buildTimelineLanes
import com.ancilla.companion.ui.runs.clipFlowLabel
import com.ancilla.companion.ui.runs.computeConduitSegments
import com.ancilla.companion.ui.runs.computeKpiRowPartition
import com.ancilla.companion.ui.runs.computeLiveFlowLayout
import com.ancilla.companion.ui.runs.effectiveDispatchStatus
import com.ancilla.companion.ui.runs.findDispatchInspectorContext
import com.ancilla.companion.ui.runs.formatDurationShort
import com.ancilla.companion.ui.runs.truncateTimelineGutterLabel
import com.ancilla.companion.ui.settings.SettingsStatusFormatters
import com.ancilla.companion.ui.theme.AncillaDarkExtendedColors
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightExtendedColors
import com.ancilla.companion.ui.theme.AncillaTextStyles
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.pow

class Tier5AdversarialParityE2ETest {

    private fun srgbToLinear(c: Float): Double =
        if (c <= 0.04045f) c / 12.92 else ((c + 0.055) / 1.055).pow(2.4)

    private fun relativeLuminance(c: Color): Double =
        0.2126 * srgbToLinear(c.red) + 0.7152 * srgbToLinear(c.green) + 0.0722 * srgbToLinear(c.blue)

    private fun contrastRatio(fg: Color, bg: Color): Double {
        val l1 = relativeLuminance(fg)
        val l2 = relativeLuminance(bg)
        return (maxOf(l1, l2) + 0.05) / (minOf(l1, l2) + 0.05)
    }

    @Test
    fun `non-live run with stale running dispatch reports zero active fraction across conduit, phase rail, timeline, and flow`() {
        val d1 = OrchestratorDispatchSummary(
            dispatchId = "d1",
            callsign = "Scout",
            displayLabel = "Gemini",
            mode = "read-only",
            status = "completed",
        )
        val d2 = OrchestratorDispatchSummary(
            dispatchId = "d2",
            callsign = "Forge",
            displayLabel = "Qwen",
            mode = "workspace-write",
            status = "running",
        )
        val d3 = OrchestratorDispatchSummary(
            dispatchId = "d3",
            callsign = "Audit",
            displayLabel = "Claude",
            mode = "read-only",
            status = "failed",
        )
        val run = OrchestratorRunSummary(
            runId = "run-stale-running",
            status = "failed",
            phase = "verifying",
            wave = 2,
            maxWaves = 2,
            waves = listOf(
                OrchestratorWaveSummary(wave = 1, kind = "dispatch", dispatches = listOf(d1)),
                OrchestratorWaveSummary(wave = 2, kind = "verify", dispatches = listOf(d2, d3)),
            ),
        )
        assertFalse(run.isLive)

        val conduit = computeConduitSegments(run)
        assertEquals(0f, conduit.activeFraction, 0.0001f)

        val rail = buildPhaseRailItems(run)
        assertTrue(rail.all { it.activeFraction == 0f })
        assertTrue(rail.none { it.state == PhaseCapsuleState.LIVE })

        val lanes = buildTimelineLanes(run)
        assertTrue(lanes.none { it.state == PhaseCapsuleState.LIVE })

        val flow = computeLiveFlowLayout(run, widthPx = 1000f)
        assertTrue(
            "Non-live run must not emit animated LIVE or VERIFY edges",
            flow.edges.none { it.state == FlowEdgeState.LIVE || it.state == FlowEdgeState.VERIFY },
        )
    }

    @Test
    fun `flow node height scales with enlarged rowPitchPx for 200 percent font scale`() {
        val run = OrchestratorRunSummary(
            runId = "r-font200",
            status = "running",
            phase = "executing",
            wave = 1,
            maxWaves = 1,
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary(
                            dispatchId = "d1",
                            callsign = "Forge",
                            displayLabel = "Gemini 2.5 Pro",
                            status = "running",
                        ),
                    ),
                ),
            ),
        )
        val twoLineMinHeightDp = resolveSafeLineHeightSp(AncillaTextStyles.captionMono).value * 2f * 2.0f
        val layout = computeLiveFlowLayout(
            run = run,
            widthPx = 640f,
            minHeightPx = 148f * 1.55f,
            rowPitchPx = 48f * 1.55f,
            denseRowPitchPx = 44f * 1.55f,
            topPadPx = 28f * 1.55f,
            botPadPx = 14f * 1.55f,
            viaMinSeparationPx = 11f,
            densityScale = 1f,
        )
        val node = layout.nodes.single()
        assertTrue(
            "Flow node height (${node.height}dp) must accommodate 2 captionMono lines at 200% fontScale (${twoLineMinHeightDp}dp)",
            node.height >= twoLineMinHeightDp,
        )
    }

    @Test
    fun `truncation helpers never split UTF-16 surrogate pairs`() {
        val flowClipped = clipFlowLabel("Test \uD83D\uDE80 Run", 7)
        assertFalse(
            "clipFlowLabel must not leave a trailing lone high surrogate: $flowClipped",
            flowClipped.dropLast(1).lastOrNull()?.let { Character.isHighSurrogate(it) } == true,
        )
        assertEquals("", clipFlowLabel("\uD83D\uDE80", 1))

        val gutterClipped = truncateTimelineGutterLabel("ABC\uD83D\uDE80EFG", 5)
        assertFalse(
            "truncateTimelineGutterLabel must not leave a trailing lone high surrogate: $gutterClipped",
            gutterClipped.dropLast(1).lastOrNull()?.let { Character.isHighSurrogate(it) } == true,
        )
        assertEquals("", truncateTimelineGutterLabel("\uD83D\uDE80", 1))

        assertEquals(listOf("A", "\uD83D\uDE80", "B"), RollingDigitsPolicy.splitCodePoints("A\uD83D\uDE80B"))
    }

    @Test
    fun `normalizer sanitizes negative waves, negative budget, and out-of-range convergence values`() {
        val payload = Json.parseToJsonElement(
            """{
              "runId": "r-adv-norm",
              "status": "completed",
              "wave": -2,
              "maxWaves": 0,
              "convergence": {
                "score": 150.0,
                "status": "converging",
                "verificationCoverage": 1e300,
                "agreementScore": -0.5,
                "diversityScore": 2.5,
                "missionCoverage": 1.2,
                "certaintyScore": -1.0
              },
              "budgetLedger": {
                "totalTokens": -100,
                "estimatedCostUsd": -12.5
              }
            }""",
        ).jsonObject

        val run = OrchestratorRunNormalizer.fromSseJson(payload, fallbackSessionId = "s1")
        assertNotNull(run)
        run!!
        assertTrue(run.wave >= 0)
        assertTrue(run.maxWaves >= 1)
        val conv = run.convergence!!
        assertTrue(conv.scorePercent() in 0..100)
        assertTrue(conv.verificationCoverage in 0.0..1.0)
        assertTrue(conv.agreementScore in 0.0..1.0)
        assertTrue(conv.diversityScore in 0.0..1.0)
        assertTrue(conv.missionCoverage in 0.0..1.0)
        assertTrue((conv.certaintyScore ?: 0.0) in 0.0..1.0)
        val budget = run.budgetLedger!!
        assertTrue(budget.totalTokens >= 0L)
        assertTrue(budget.estimatedCostUsd >= 0.0)
    }

    @Test
    fun `dark and light themes meet WCAG 2_1 AA text and non-text contrast`() {
        fun assertPalette(colors: AncillaExtendedColors) {
            val textPairs = listOf(
                colors.fg to colors.bg,
                colors.fgMuted to colors.bg,
                colors.fgSubtle to colors.bg,
                colors.fgMuted to colors.bgRaised,
                colors.fgSubtle to colors.bgRaised,
                colors.fgSubtle to colors.bgSunken,
                colors.brandText to colors.bgRaised,
                colors.cyberText to colors.bgRaised,
                colors.ionText to colors.bgRaised,
                colors.okText to colors.bgRaised,
                colors.warnText to colors.bgRaised,
                colors.dangerText to colors.bgRaised,
                colors.bg to colors.bargeInCoral,
            )
            textPairs.forEach { (fg, bg) ->
                assertTrue("Expected >= 4.5:1 contrast", contrastRatio(fg, bg) >= 4.5)
            }
            assertTrue(
                "laneDone on bgRaised must meet >= 3.0:1 non-text contrast",
                contrastRatio(colors.laneDone, colors.bgRaised) >= 3.0,
            )
        }
        assertPalette(AncillaDarkExtendedColors)
        assertPalette(AncillaLightExtendedColors)
    }

    @Test
    fun `fleetNarrative without accountLogin or accountName avoids awkward 'as connected'`() {
        val narrative = SettingsStatusFormatters.fleetNarrative(
            CompanionFleetSnapshot(ok = true, tailscaleConnected = true, accountLogin = null, accountName = null),
        )
        assertFalse("Must not produce awkward 'as connected': $narrative", narrative.contains("as connected"))
        assertEquals(
            "Tailscale is connected. Online machines running Ancilla share their GPU models automatically with no API key required.",
            narrative,
        )
    }

    @Test
    fun `more than 8 waves and 8 executors per wave lay out without crash or empty dimensions`() {
        val waves = (1..12).map { w ->
            OrchestratorWaveSummary(
                wave = w,
                kind = if (w == 12) "verify" else "execute",
                goal = "Wave $w",
                dispatches = (1..12).map { e ->
                    OrchestratorDispatchSummary(
                        dispatchId = "w${w}e${e}",
                        callsign = "exec$e",
                        displayLabel = "Agent $e",
                        mode = "read-only",
                        status = if (w < 12) "completed" else "running",
                    )
                },
            )
        }
        val run = OrchestratorRunSummary(
            runId = "r-large-12x12",
            status = "running",
            phase = "executing",
            wave = 12,
            maxWaves = 12,
            waves = waves,
        )
        val flow = computeLiveFlowLayout(run, widthPx = 1000f)
        assertTrue(flow.canvasWidth > 0f && flow.canvasHeight > 0f)
        assertEquals(3, flow.waveHeaders.size)
        assertEquals(9, flow.hiddenPriorWaves)
        assertEquals(36, flow.nodes.size)

        val rail = buildPhaseRailItems(run)
        assertEquals(12, rail.size)
        val lanes = buildTimelineLanes(run)
        assertEquals(12, lanes.size)
        assertTrue(lanes.all { it.startFrac in 0f..1f && it.endFrac in it.startFrac..1f })
    }

    @Test
    fun `uncovered boundary helpers handle zero, negative, overflow, surrogate, and blank inputs`() {
        assertEquals("0ms", formatDurationShort(-100L))
        assertEquals("0ms", formatDurationShort(0L))
        assertEquals("5s", formatDurationShort(5_000L))
        assertEquals("1m 5s", formatDurationShort(65_000L))
        assertEquals("1h 01m", formatDurationShort(3_660_000L))

        assertTrue(computeKpiRowPartition(0, 360f, 1f).isEmpty())
        assertTrue(computeKpiRowPartition(6, 320f, 2.0f).flatten().size == 6)

        assertEquals(RollingDigitsPolicy.RollDirection.Down, RollingDigitsPolicy.resolveDirection("10", "9"))
        assertEquals(RollingDigitsPolicy.RollDirection.Down, RollingDigitsPolicy.resolveDirection("-5", "-10"))
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("99999999999999999999", "1"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Up,
            RollingDigitsPolicy.resolveDirection("99999999999999999999", "100000000000000000000"),
        )
        assertFalse(RollingDigitsPolicy.shouldAnimate(699L, reducedMotion = false))
        assertTrue(RollingDigitsPolicy.shouldAnimate(700L, reducedMotion = false))
        assertFalse(RollingDigitsPolicy.shouldAnimate(5_000L, reducedMotion = true))

        val resolvedSp = resolveSafeLineHeightSp(TextStyle(fontSize = 12.sp))
        assertTrue(resolvedSp.isSp && resolvedSp.value > 12f)

        val emojiOverflow = "a".repeat(VoiceProtocol.MAX_TEXT_CHARS - 1) + "\uD83D\uDE80"
        val clamped = clampOutgoingTurnText(emojiOverflow)!!
        assertEquals(VoiceProtocol.MAX_TEXT_CHARS - 1, clamped.length)

        assertEquals("AB-12 CD!@#34_XY", normalizePairCodeInput("ab-12 cd!@#34_xy"))
        assertFalse(canSubmitManualPairing(busy = false, serverUrl = "", pairCode = "AB12CD34"))
        assertFalse(canSubmitManualPairing(busy = false, serverUrl = "192.168.1.5:8080", pairCode = "   "))
        assertFalse(canSubmitManualPairing(busy = true, serverUrl = "192.168.1.5:8080", pairCode = "AB12CD34"))
        assertTrue(canSubmitManualPairing(busy = false, serverUrl = "192.168.1.5:8080", pairCode = "AB12CD34"))
        assertFalse(canSubmitJsonPairing(busy = false, qrJson = "   "))
        assertTrue(canSubmitJsonPairing(busy = false, qrJson = """{"host":"10.0.0.1"}"""))

        assertEquals("0 B", AncillaFormatters.formatBytes(-5L))
        assertNull(SettingsStatusFormatters.formatMemorySummary(FleetHardwareSummaryView(totalMemoryMiB = 0)))
        assertTrue(buildRunKpiCells(OrchestratorRunSummary(runId = "k1", status = "queued")).isNotEmpty())
    }

    @Test
    fun `RollingDigitsPolicy decimal comparisons resolve Down and Up accurately`() {
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("12.5", "12.4"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Up,
            RollingDigitsPolicy.resolveDirection("12.4", "12.5"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("1,234.50 ms", "1,234.49 ms"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("-0.25", "-0.75"),
        )
    }

    @Test
    fun `computeLiveFlowLayout scales leadWidth and node width horizontally at 200 percent font scale`() {
        val run = OrchestratorRunSummary(
            runId = "r-font200-horiz",
            status = "running",
            phase = "verifying",
            wave = 3,
            maxWaves = 3,
            waves = (1..3).map { w ->
                OrchestratorWaveSummary(
                    wave = w,
                    kind = when (w) {
                        1 -> "dispatch"
                        2 -> "execute"
                        else -> "verify"
                    },
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d-$w-1", "Sentinel", "MedGemma 27B", mode = "visual", status = "running"),
                        OrchestratorDispatchSummary("d-$w-2", "Forge", "Qwen 2.5", mode = "workspace-write", status = "completed"),
                    ),
                )
            },
        )
        for ((widthPx, fontScale) in listOf(320f to 1.65f, 640f to 2.0f, 1056f to 2.0f)) {
            val layout = computeLiveFlowLayout(
                run = run,
                widthPx = widthPx,
                densityScale = 1f,
                fontScale = fontScale,
            )
            assertTrue(
                "leadWidth (${layout.leadWidth}) must scale above 88*1.65 at fontScale=$fontScale",
                layout.leadWidth >= 88f * 1.65f - 0.1f,
            )
            assertTrue(
                "All nodes must have legible width well above 52px at width=$widthPx fontScale=$fontScale",
                layout.nodes.all { it.width >= 96f * 1.65f - 0.1f && it.width > 52f },
            )
            val headerXs = layout.waveHeaders.map { it.centerX }
            assertEquals(3, headerXs.size)
            assertTrue(layout.leadCenter.x < headerXs.first())
            assertTrue(headerXs[0] < headerXs[1] && headerXs[1] < headerXs[2])
            assertTrue(headerXs.last() < layout.synthCenter.x)
            assertTrue(layout.edges.all { it.end.x > it.start.x })
        }
    }

    @Test
    fun `effectiveDispatchStatus and inspector context gate stale running dispatches on non-live runs`() {
        assertEquals("cancelled", effectiveDispatchStatus(status = "running", isRunLive = false))
        assertEquals("cancelled", effectiveDispatchStatus(status = "RUNNING", isRunLive = false))
        assertEquals("running", effectiveDispatchStatus(status = "running", isRunLive = true))
        assertEquals("completed", effectiveDispatchStatus(status = "completed", isRunLive = false))

        val failedRun = OrchestratorRunSummary(
            runId = "r-stale-insp",
            status = "failed",
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d-stale", "Forge", "Gemini", status = "running"),
                    ),
                ),
            ),
        )
        assertFalse(failedRun.isLive)
        val ctx = findDispatchInspectorContext(failedRun, "d-stale")
        assertNotNull(ctx)
        assertFalse(ctx!!.isRunLive)
        assertEquals("cancelled", effectiveDispatchStatus(ctx.dispatch.status, ctx.isRunLive))
    }
}
