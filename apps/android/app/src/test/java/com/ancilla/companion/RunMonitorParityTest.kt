package com.ancilla.companion

import androidx.compose.ui.graphics.Color
import com.ancilla.companion.core.model.OrchestratorBudgetSummary
import com.ancilla.companion.core.model.OrchestratorClaimPoolSummary
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorFaultLineSummary
import com.ancilla.companion.core.model.OrchestratorHarborSummary
import com.ancilla.companion.core.model.OrchestratorHypothesisSummary
import com.ancilla.companion.core.model.OrchestratorLeadSummary
import com.ancilla.companion.core.model.OrchestratorResilienceSummary
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorSynthesisCoherenceSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.ui.runs.FlowEdgeKind
import com.ancilla.companion.ui.runs.FlowEdgeState
import com.ancilla.companion.ui.runs.FlowPoint
import com.ancilla.companion.ui.runs.PhaseCapsuleState
import com.ancilla.companion.ui.runs.RunFilter
import com.ancilla.companion.ui.runs.RunMonitorFormatters
import com.ancilla.companion.ui.runs.RunTone
import com.ancilla.companion.ui.runs.buildPhaseRailItems
import com.ancilla.companion.ui.runs.buildRunKpiCells
import com.ancilla.companion.ui.runs.buildTimelineLanes
import com.ancilla.companion.ui.runs.computeConduitSegments
import com.ancilla.companion.ui.runs.computeKpiRowPartition
import com.ancilla.companion.ui.runs.computeLiveFlowLayout
import com.ancilla.companion.ui.runs.countRunsByFilter
import com.ancilla.companion.ui.runs.evalHorizontalCubic
import com.ancilla.companion.ui.runs.filterOrchestratorRuns
import com.ancilla.companion.ui.runs.findDispatchInspectorContext
import com.ancilla.companion.ui.runs.formatDurationShort
import com.ancilla.companion.ui.runs.parseIsoInstantMillis
import com.ancilla.companion.ui.runs.placeNonCollidingVia
import com.ancilla.companion.ui.runs.resolveExecutionModeVisual
import com.ancilla.companion.ui.runs.resolveRunProgressColors
import com.ancilla.companion.ui.runs.resolveRunStatusVisual
import com.ancilla.companion.ui.runs.resolveToneVisual
import com.ancilla.companion.ui.runs.resolveTxnBadgeVisual
import com.ancilla.companion.ui.runs.splitEarlierRuns
import com.ancilla.companion.ui.runs.truncateTimelineGutterLabel
import com.ancilla.companion.ui.theme.AncillaDarkExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightExtendedColors
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RunMonitorParityTest {

    @Test
    fun `filterOrchestratorRuns and countRunsByFilter handle status and multi-field query`() {
        val runs = listOf(
            OrchestratorRunSummary(
                runId = "r-live",
                status = "running",
                prompt = "Verify Harbor isolation",
                sessionTitle = "Security Audit",
                topologyName = "Adversarial Cross-Verification",
                lead = OrchestratorLeadSummary(displayLabel = "Gemini 2.5 Pro"),
                executors = listOf(
                    OrchestratorExecutorSummary("e1", "Forge", "Gemini 2.5 Pro", mode = "workspace-write"),
                    OrchestratorExecutorSummary("e2", "Sentinel", "MedGemma 27B", mode = "visual"),
                ),
            ),
            OrchestratorRunSummary(
                runId = "r-done",
                status = "completed",
                prompt = "Migrate theme tokens",
                waves = listOf(
                    OrchestratorWaveSummary(
                        wave = 1,
                        dispatches = listOf(
                            OrchestratorDispatchSummary("d1", "Verifier", "Qwen3 32B", activity = "Checked contrast ratios"),
                        ),
                    ),
                ),
            ),
            OrchestratorRunSummary(
                runId = "r-fail",
                status = "failed",
                prompt = "Deploy sandbox patch",
            ),
        )

        val counts = countRunsByFilter(runs)
        assertEquals(3, counts.all)
        assertEquals(1, counts.live)
        assertEquals(1, counts.completed)
        assertEquals(1, counts.failed)

        assertEquals(listOf("r-live"), filterOrchestratorRuns(runs, RunFilter.LIVE, "").map { it.runId })
        assertEquals(listOf("r-done"), filterOrchestratorRuns(runs, RunFilter.COMPLETED, "").map { it.runId })
        assertEquals(listOf("r-fail"), filterOrchestratorRuns(runs, RunFilter.FAILED, "").map { it.runId })

        // Query matches executor callsign, dispatch activity, sessionTitle, and topology
        assertEquals(listOf("r-live"), filterOrchestratorRuns(runs, RunFilter.ALL, "sentinel").map { it.runId })
        assertEquals(listOf("r-live"), filterOrchestratorRuns(runs, RunFilter.ALL, "security audit").map { it.runId })
        assertEquals(listOf("r-done"), filterOrchestratorRuns(runs, RunFilter.ALL, "contrast ratios").map { it.runId })
        assertTrue(filterOrchestratorRuns(runs, RunFilter.FAILED, "sentinel").isEmpty())
    }

    @Test
    fun `splitEarlierRuns keeps live runs primary and summarizes earlier history`() {
        val single = listOf(OrchestratorRunSummary(runId = "r1", status = "completed"))
        val singleSplit = splitEarlierRuns(single)
        assertEquals(1, singleSplit.primaryRuns.size)
        assertTrue(singleSplit.earlierRuns.isEmpty())

        val mixed = listOf(
            OrchestratorRunSummary(runId = "r1", status = "running"),
            OrchestratorRunSummary(runId = "r2", status = "completed"),
            OrchestratorRunSummary(runId = "r3", status = "failed"),
            OrchestratorRunSummary(runId = "r4", status = "cancelled"),
        )
        val mixedSplit = splitEarlierRuns(mixed)
        assertEquals(listOf("r1"), mixedSplit.primaryRuns.map { it.runId })
        assertEquals(listOf("r2", "r3", "r4"), mixedSplit.earlierRuns.map { it.runId })
        assertEquals("1 done · 1 failed · 1 stopped", mixedSplit.earlierSummary)

        val finishedOnly = listOf(
            OrchestratorRunSummary(runId = "c1", status = "completed"),
            OrchestratorRunSummary(runId = "c2", status = "completed"),
        )
        val finSplit = splitEarlierRuns(finishedOnly)
        assertEquals(listOf("c1"), finSplit.primaryRuns.map { it.runId })
        assertEquals(listOf("c2"), finSplit.earlierRuns.map { it.runId })
        assertEquals("1 done", finSplit.earlierSummary)
    }

    @Test
    fun `computeConduitSegments derives proportional dispatch segments and falls back cleanly`() {
        val multiRun = OrchestratorRunSummary(
            runId = "r-seg",
            status = "running",
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d1", status = "completed"),
                        OrchestratorDispatchSummary("d2", status = "completed"),
                        OrchestratorDispatchSummary("d3", status = "running"),
                        OrchestratorDispatchSummary("d4", status = "queued"),
                        OrchestratorDispatchSummary("d5", status = "failed"),
                    ),
                ),
            ),
        )
        val seg = computeConduitSegments(multiRun)
        assertEquals(0.4f, seg.doneFraction, 0.001f)
        assertEquals(0.2f, seg.activeFraction, 0.001f)
        assertEquals(0.2f, seg.waitingFraction, 0.001f)
        assertEquals(0.2f, seg.failedFraction, 0.001f)
        assertEquals(0.0f, seg.skippedFraction, 0.001f)
        assertEquals(2, seg.doneCount)
        assertEquals(5, seg.totalCount)
        assertEquals(60, seg.completedRatioPct) // 2 done + 1 failed = 3/5 settled

        val emptyWavesFailed = OrchestratorRunSummary(
            runId = "r-empty-fail",
            status = "failed",
            phase = "verifying",
            wave = 1,
            maxWaves = 3,
        )
        val failSeg = computeConduitSegments(emptyWavesFailed)
        assertTrue(failSeg.failedFraction > 0f)
        assertEquals(0f, failSeg.doneFraction, 0.001f)
        assertEquals(3, failSeg.totalCount)
    }

    @Test
    fun `buildRunKpiCells and computeKpiRowPartition balance 5 and 6 cell grids without empty voids`() {
        val runWithTimestamp = OrchestratorRunSummary(
            runId = "r-kpi",
            status = "running",
            phase = "verifying",
            wave = 2,
            maxWaves = 4,
            executors = listOf(
                OrchestratorExecutorSummary("e1", "Forge", "Gemini", mode = "workspace-write"),
                OrchestratorExecutorSummary("e2", "Sentinel", "MedGemma", mode = "visual"),
            ),
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    dispatches = listOf(OrchestratorDispatchSummary("d1", "Forge", status = "completed")),
                ),
            ),
            convergence = OrchestratorConvergenceSummary(score = 84.0, status = "converging"),
            harborSummary = OrchestratorHarborSummary(status = "passed", passedTests = 12, executedTests = 12, baselineTests = 12),
            budgetLedger = OrchestratorBudgetSummary(totalTokens = 12_500L, estimatedCostUsd = 0.015),
            startedAt = "2026-12-12T10:00:00Z",
            endedAt = "2026-12-12T10:02:05Z",
        )
        val sixCells = buildRunKpiCells(runWithTimestamp)
        assertEquals(6, sixCells.size)
        assertEquals("2m 5s", sixCells.last().value)

        val runNoTimestamp = runWithTimestamp.copy(createdAt = "", startedAt = null, endedAt = null, resilience = null)
        val fiveCells = buildRunKpiCells(runNoTimestamp)
        assertEquals(5, fiveCells.size)

        // 5-cell balanced 3+2 partition at standard mobile width (360dp)
        assertEquals(listOf(listOf(0, 1, 2), listOf(3, 4)), computeKpiRowPartition(5, 360f, 1.0f))
        // 6-cell balanced 3+3 partition at 360dp
        assertEquals(listOf(listOf(0, 1, 2), listOf(3, 4, 5)), computeKpiRowPartition(6, 360f, 1.0f))
        // Narrow < 340dp or fontScale 1.5f drops to 2-up rows
        assertEquals(listOf(listOf(0, 1), listOf(2, 3), listOf(4)), computeKpiRowPartition(5, 320f, 1.0f))
        assertEquals(listOf(listOf(0, 1), listOf(2, 3), listOf(4, 5)), computeKpiRowPartition(6, 360f, 1.5f))
        // High accessibility fontScale >= 1.75f stacks 1-col
        assertEquals(listOf(listOf(0), listOf(1), listOf(2), listOf(3), listOf(4)), computeKpiRowPartition(5, 360f, 2.0f))
        // Tablet >= 700dp shows single full row
        assertEquals(listOf(listOf(0, 1, 2, 3, 4)), computeKpiRowPartition(5, 760f, 1.0f))
    }

    @Test
    fun `buildPhaseRailItems maps existing waves plus planned waves up to maxWaves`() {
        val run = OrchestratorRunSummary(
            runId = "r-phase",
            status = "running",
            wave = 2,
            maxWaves = 4,
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "dispatch",
                    dispatches = listOf(OrchestratorDispatchSummary("d1", status = "completed")),
                ),
                OrchestratorWaveSummary(
                    wave = 2,
                    kind = "verify",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d2", status = "completed"),
                        OrchestratorDispatchSummary("d3", status = "running"),
                    ),
                ),
            ),
        )
        val items = buildPhaseRailItems(run)
        assertEquals(4, items.size)
        assertEquals(PhaseCapsuleState.DONE, items[0].state)
        assertEquals("1/1", items[0].countSummary)
        assertEquals(PhaseCapsuleState.LIVE, items[1].state)
        assertEquals("1/2", items[1].countSummary)
        assertEquals(PhaseCapsuleState.PLANNED, items[2].state)
        assertEquals(PhaseCapsuleState.PLANNED, items[3].state)
    }

    @Test
    fun `truncateTimelineGutterLabel matches Web compaction rules and buildTimelineLanes produces valid spans`() {
        assertEquals("W1 Dispatch", truncateTimelineGutterLabel("Wave 1 · Dispatch"))
        assertEquals("W10 Disp", truncateTimelineGutterLabel("Wave 10 · Dispatch"))
        assertEquals("W10 Execute", truncateTimelineGutterLabel("Wave 10 · Execute"))
        assertEquals("W100 Exec", truncateTimelineGutterLabel("Wave 100 · Execute"))
        assertEquals("R2 / 12", truncateTimelineGutterLabel("Round 2 of 12"))
        assertEquals("VeryLongNa…", truncateTimelineGutterLabel("VeryLongNameLabel"))

        val run = OrchestratorRunSummary(
            runId = "r-tl",
            status = "running",
            wave = 1,
            maxWaves = 3,
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "dispatch",
                    dispatches = listOf(OrchestratorDispatchSummary("d1", status = "running")),
                ),
            ),
        )
        val lanes = buildTimelineLanes(run)
        assertEquals(3, lanes.size)
        assertEquals(PhaseCapsuleState.LIVE, lanes[0].state)
        assertEquals(PhaseCapsuleState.PLANNED, lanes[1].state)
        assertTrue(lanes[1].isQuietOrNoUpdate)
        assertEquals(0f, lanes[0].startFrac, 0.001f)
        assertEquals(1f, lanes[2].endFrac, 0.001f)
    }

    @Test
    fun `computeLiveFlowLayout renders ALL dispatches across latest 3 waves without capping and avoids via collisions`() {
        val roster = (1..8).map { idx ->
            OrchestratorExecutorSummary("k$idx", "EX-$idx", "Model $idx", mode = if (idx % 2 == 0) "visual" else "workspace-write")
        }
        val dispatchesWave4 = roster.reversed().mapIndexed { i, ex ->
            OrchestratorDispatchSummary(
                dispatchId = "w4-$i",
                callsign = ex.callsign,
                displayLabel = ex.displayLabel,
                mode = ex.mode,
                status = if (i < 5) "running" else "completed",
                verifyArtifactId = if (i == 0) "art-w3-1" else null,
            )
        }
        val run = OrchestratorRunSummary(
            runId = "r-flow-8",
            status = "running",
            phase = "verifying",
            wave = 4,
            maxWaves = 4,
            executors = roster,
            waves = listOf(
                OrchestratorWaveSummary(wave = 1, kind = "dispatch", dispatches = listOf(OrchestratorDispatchSummary("w1-1", "EX-1", status = "completed"))),
                OrchestratorWaveSummary(wave = 2, kind = "execute", dispatches = listOf(OrchestratorDispatchSummary("w2-1", "EX-1", status = "completed", artifactId = "art-w2-1"))),
                OrchestratorWaveSummary(wave = 3, kind = "refine", dispatches = listOf(OrchestratorDispatchSummary("w3-1", "EX-2", status = "completed", artifactId = "art-w3-1", dependsOnArtifacts = listOf("art-w2-1")))),
                OrchestratorWaveSummary(wave = 4, kind = "verify", dispatches = dispatchesWave4),
            ),
        )

        val layout = computeLiveFlowLayout(run, widthPx = 600f)
        // Only latest 3 waves shown -> 1 prior wave hidden
        assertEquals(1, layout.hiddenPriorWaves)
        assertEquals(3, layout.waveHeaders.size)
        // Dense mode triggered when wave 4 has >= 6 dispatches
        assertTrue(layout.dense)
        // Wave 4 renders ALL 8 dispatches in roster order (never capped at 4)
        val wave4Nodes = layout.nodes.filter { it.waveNumber == 4 }
        assertEquals(8, wave4Nodes.size)
        assertEquals((1..8).map { "EX-$it" }, wave4Nodes.map { it.dispatch.callsign })
        // EX-3..EX-8 participated in wave 4, so standbyExecutors is empty
        assertTrue(layout.standbyExecutors.isEmpty())
        // Verify wave 4 edges carry VERIFY state
        assertTrue(layout.edges.any { it.state == FlowEdgeState.VERIFY })

        // Verify non-colliding via placement respects minSeparation
        val placedVias = mutableListOf<FlowPoint>()
        val v1 = placeNonCollidingVia(0f, 100f, 50f, 100f, 100f, wantsVia = true, placedVias = placedVias, minSeparation = 11f)
        val v2 = placeNonCollidingVia(0f, 102f, 50f, 100f, 102f, wantsVia = true, placedVias = placedVias, minSeparation = 11f)
        assertNotNull(v1)
        assertNotNull(v2)
        assertTrue(hypot(v1!!.x - v2!!.x, v1.y - v2.y) >= 11f)

        // evalHorizontalCubic endpoints match sx,sy and ex,ey
        val startPt = evalHorizontalCubic(10f, 20f, 50f, 90f, 60f, 0f)
        val endPt = evalHorizontalCubic(10f, 20f, 50f, 90f, 60f, 1f)
        assertEquals(10f, startPt.x, 0.001f)
        assertEquals(20f, startPt.y, 0.001f)
        assertEquals(90f, endPt.x, 0.001f)
        assertEquals(60f, endPt.y, 0.001f)
    }

    @Test
    fun `findDispatchInspectorContext matches wave goal and executor metadata`() {
        val run = OrchestratorRunSummary(
            runId = "r-insp",
            executors = listOf(
                OrchestratorExecutorSummary("e2", "Sentinel", "MedGemma 27B", providerId = "api", locality = "tailnet", mode = "visual", hasVision = true),
            ),
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 2,
                    kind = "verify",
                    goal = "Check Harbor isolation",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("disp-9", "sentinel", "MedGemma 27B", mode = "visual", status = "failed", error = "Timeout"),
                    ),
                ),
            ),
        )
        val ctx = findDispatchInspectorContext(run, "disp-9")
        assertNotNull(ctx)
        assertEquals(2, ctx!!.waveNumber)
        assertEquals("Check Harbor isolation", ctx.waveGoal)
        assertEquals("tailnet", ctx.executor?.locality)
        assertTrue(ctx.executor?.hasVision == true)
        assertNull(findDispatchInspectorContext(run, "missing"))
    }

    @Test
    fun `parseIsoInstantMillis and formatDurationShort handle valid and malformed timestamps`() {
        val t0 = parseIsoInstantMillis("2026-12-12T10:00:00Z")
        val t1 = parseIsoInstantMillis("2026-12-12T10:02:14Z")
        assertNotNull(t0)
        assertNotNull(t1)
        assertEquals("2m 14s", formatDurationShort(t1!! - t0!!))
        assertEquals("420ms", formatDurationShort(420L))
        assertEquals("1h 05m", formatDurationShort(3_900_000L))
        assertNull(parseIsoInstantMillis(""))
        assertNull(parseIsoInstantMillis("not-a-timestamp"))
    }

    @Test
    fun `all Run Monitor Dark and Light text and chip pairs pass WCAG AA 4_5 contrast`() {
        val schemes = listOf(
            "Dark" to AncillaDarkExtendedColors,
            "Light" to AncillaLightExtendedColors,
        )
        val statuses = listOf("running", "queued", "completed", "partial", "interrupted", "failed", "cancelled", "unknown")
        val modes = listOf("workspace-write", "read-only", "pure-inference", "visual", "custom")
        val txns = listOf("git-worktree", "nongit-shadow", "degraded-in-place")

        for ((schemeName, colors) in schemes) {
            val statusVisuals = statuses.map { "status:$it" to resolveRunStatusVisual(it, colors) }
            val toneVisuals = RunTone.entries.map { "tone:${it.name}" to resolveToneVisual(it, colors) }
            val modeVisuals = modes.map { "mode:$it" to resolveExecutionModeVisual(it, colors) }
            val txnVisuals = txns.mapNotNull { t -> resolveTxnBadgeVisual(t, colors)?.let { "txn:$t" to it } }

            for ((label, pair) in statusVisuals + toneVisuals + modeVisuals + txnVisuals) {
                val compositedContainer = compositeOver(pair.container, colors.bgRaised)
                val onChip = contrastRatio(pair.content, compositedContainer)
                val onRaised = contrastRatio(pair.content, colors.bgRaised)
                val onSunken = contrastRatio(pair.content, colors.bgSunken)
                assertTrue("$schemeName $label on composited chip ($onChip) must be >= 4.5", onChip >= 4.5)
                assertTrue("$schemeName $label on bgRaised ($onRaised) must be >= 4.5", onRaised >= 4.5)
                assertTrue("$schemeName $label on bgSunken ($onSunken) must be >= 4.5", onSunken >= 4.5)
            }

            // Progress colors non-empty
            val (pStart, pEnd) = resolveRunProgressColors(isFailed = false, colors = colors)
            assertEquals(colors.brand, pStart)
            assertEquals(colors.cyber, pEnd)
            val (fStart, fEnd) = resolveRunProgressColors(isFailed = true, colors = colors)
            assertEquals(colors.danger, fStart)
            assertEquals(colors.warn, fEnd)
        }
    }

    @Test
    fun `buildPhaseRailItems and buildTimelineLanes handle more than 8 waves without crashing`() {
        for (waveCount in 9..12) {
            val waves = (1..waveCount).map { idx ->
                OrchestratorWaveSummary(
                    wave = idx,
                    kind = if (idx == waveCount) "verify" else "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary(
                            dispatchId = "d-$idx",
                            callsign = "EX-1",
                            status = if (idx == waveCount) "running" else "completed",
                        ),
                    ),
                )
            }
            val run = OrchestratorRunSummary(
                runId = "r-many-$waveCount",
                status = "running",
                wave = waveCount,
                maxWaves = 12,
                waves = waves,
            )

            val railItems = buildPhaseRailItems(run)
            assertEquals(waveCount, railItems.size)
            assertEquals((1..waveCount).toList(), railItems.map { it.waveIndex })
            assertEquals(PhaseCapsuleState.LIVE, railItems.last().state)

            val lanes = buildTimelineLanes(run)
            assertEquals(waveCount, lanes.size)
            assertEquals(0f, lanes.first().startFrac, 0.001f)
            assertEquals(1f, lanes.last().endFrac, 0.001f)
            assertEquals(PhaseCapsuleState.LIVE, lanes.last().state)
        }
    }

    @Test
    fun `ended run with stale running dispatch never renders PhaseCapsuleState LIVE`() {
        val run = OrchestratorRunSummary(
            runId = "r-stale-fail",
            status = "failed",
            wave = 2,
            maxWaves = 3,
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "dispatch",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d1", callsign = "EX-1", status = "running"),
                    ),
                ),
                OrchestratorWaveSummary(
                    wave = 2,
                    kind = "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d2", callsign = "EX-1", status = "running"),
                        OrchestratorDispatchSummary("d3", callsign = "EX-2", status = "failed"),
                    ),
                ),
                OrchestratorWaveSummary(
                    wave = 3,
                    kind = "verify",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d4", callsign = "EX-2", status = "queued"),
                    ),
                ),
            ),
        )

        assertFalse(run.isLive)
        val railItems = buildPhaseRailItems(run)
        assertEquals(3, railItems.size)
        assertTrue(railItems.none { it.state == PhaseCapsuleState.LIVE })
        assertEquals(PhaseCapsuleState.DONE, railItems[0].state)
        assertEquals(PhaseCapsuleState.FAILED, railItems[1].state)
        assertEquals(PhaseCapsuleState.PLANNED, railItems[2].state)

        val lanes = buildTimelineLanes(run)
        assertEquals(3, lanes.size)
        assertTrue(lanes.none { it.state == PhaseCapsuleState.LIVE })
        assertEquals(PhaseCapsuleState.DONE, lanes[0].state)
        assertEquals(PhaseCapsuleState.FAILED, lanes[1].state)
        assertEquals(PhaseCapsuleState.PLANNED, lanes[2].state)
    }

    @Test
    fun `computeLiveFlowLayout keeps monotonic columns and forward edges at narrow widths`() {
        val runWith5Waves = OrchestratorRunSummary(
            runId = "r-narrow-5",
            status = "running",
            phase = "verifying",
            wave = 5,
            maxWaves = 5,
            executors = listOf(
                OrchestratorExecutorSummary("e1", "Forge", "Gemini 2.5 Pro", mode = "workspace-write"),
                OrchestratorExecutorSummary("e2", "Sentinel", "MedGemma 27B", mode = "visual"),
            ),
            waves = (1..5).map { w ->
                OrchestratorWaveSummary(
                    wave = w,
                    kind = if (w == 5) "verify" else "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d-$w-1", "Forge", "Gemini 2.5 Pro", status = if (w == 5) "running" else "completed"),
                        OrchestratorDispatchSummary("d-$w-2", "Sentinel", "MedGemma 27B", status = if (w == 5) "running" else "completed"),
                    ),
                )
            },
        )

        for ((widthPx, scale) in listOf(320f to 1f, 320f to 3f, 180f to 1f)) {
            val layout = computeLiveFlowLayout(runWith5Waves, widthPx = widthPx, densityScale = scale)
            val headerXs = layout.waveHeaders.map { it.centerX }
            assertEquals(3, headerXs.size)
            assertTrue("leadCenter.x must precede first wave at width=$widthPx scale=$scale", layout.leadCenter.x < headerXs.first())
            for (i in 0 until headerXs.lastIndex) {
                assertTrue(
                    "waveHeaders must strictly increase at width=$widthPx scale=$scale: $headerXs",
                    headerXs[i] < headerXs[i + 1],
                )
            }
            assertTrue("last wave must precede synthCenter at width=$widthPx scale=$scale", headerXs.last() < layout.synthCenter.x)
            assertTrue("all edges must move strictly forward at width=$widthPx scale=$scale", layout.edges.all { it.end.x > it.start.x })
        }
    }

    @Test
    fun `truncateTimelineGutterLabel handles maxChars zero and one without throwing`() {
        assertEquals("", truncateTimelineGutterLabel("SomeLongLabel", maxChars = 0))
        assertEquals("", truncateTimelineGutterLabel("SomeLongLabel", maxChars = -3))
        assertEquals("S", truncateTimelineGutterLabel("SomeLongLabel", maxChars = 1))
        assertEquals("", truncateTimelineGutterLabel("   ", maxChars = 1))
    }

    @Test
    fun `computeLiveFlowLayout handles empty planning waves, trailing empty waves, failed synthesis edges, and priorWaveOnlyExecutors`() {
        val roster = (1..4).map { idx ->
            OrchestratorExecutorSummary("e$idx", "EX-$idx", "Model $idx", mode = "workspace-write")
        }

        // 1. Empty-dispatch planning wave stays armed in standby mode (no empty column)
        val emptyPlanningRun = OrchestratorRunSummary(
            runId = "r-empty-plan",
            status = "running",
            phase = "planning",
            wave = 1,
            maxWaves = 3,
            executors = roster,
            waves = listOf(
                OrchestratorWaveSummary(wave = 1, kind = "planning", dispatches = emptyList()),
            ),
        )
        val planLayout = computeLiveFlowLayout(emptyPlanningRun, widthPx = 640f)
        assertFalse(planLayout.hasWaves)
        assertEquals(1, planLayout.waveHeaders.size)
        assertEquals(4, planLayout.standbyNodes.size)
        assertTrue(planLayout.nodes.isEmpty())
        val planAgentsCell = buildRunKpiCells(emptyPlanningRun).first { it.key == "agents" }
        assertEquals("4", planAgentsCell.value)
        assertEquals("armed", planAgentsCell.sub)

        // 2. Trailing empty synthesis wave must not sever Wave 1 -> Synthesis conduits
        val trailingEmptySynthRun = OrchestratorRunSummary(
            runId = "r-trail-empty",
            status = "running",
            phase = "synthesizing",
            wave = 2,
            maxWaves = 3,
            executors = roster,
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d-ok", "EX-1", "Model 1", status = "completed"),
                    ),
                ),
                OrchestratorWaveSummary(wave = 2, kind = "synthesis", dispatches = emptyList()),
            ),
        )
        val trailLayout = computeLiveFlowLayout(trailingEmptySynthRun, widthPx = 640f)
        assertTrue(trailLayout.hasWaves)
        assertEquals(1, trailLayout.waveHeaders.size)
        val okSynthEdge = trailLayout.edges.first { it.key == "synth-d-ok" }
        assertEquals(FlowEdgeState.LIVE, okSynthEdge.state)

        // 3. Failed / timed-out last-wave specialist during synthesizing must emit FAILED (never LIVE) to synthesis
        val failedLastWaveRun = OrchestratorRunSummary(
            runId = "r-fail-synth",
            status = "running",
            phase = "synthesizing",
            wave = 1,
            maxWaves = 2,
            executors = roster,
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("d-done", "EX-1", "Model 1", status = "completed"),
                        OrchestratorDispatchSummary("d-fail", "EX-2", "Model 2", status = "failed"),
                        OrchestratorDispatchSummary("d-to", "EX-3", "Model 3", status = "timed_out"),
                    ),
                ),
            ),
        )
        val failSynthLayout = computeLiveFlowLayout(failedLastWaveRun, widthPx = 640f)
        assertEquals(FlowEdgeState.LIVE, failSynthLayout.edges.first { it.key == "synth-d-done" }.state)
        assertEquals(FlowEdgeState.FAILED, failSynthLayout.edges.first { it.key == "synth-d-fail" }.state)
        assertEquals(FlowEdgeState.FAILED, failSynthLayout.edges.first { it.key == "synth-d-to" }.state)

        // 4. 4+ non-empty waves where EX-1 only ran in Wave 1 surfaces EX-1 in priorWaveOnlyExecutors (and NOT standbyExecutors)
        val fourWavePriorRun = OrchestratorRunSummary(
            runId = "r-4wave-prior",
            status = "running",
            phase = "verifying",
            wave = 4,
            maxWaves = 4,
            executors = roster,
            waves = listOf(
                OrchestratorWaveSummary(wave = 1, kind = "dispatch", dispatches = listOf(OrchestratorDispatchSummary("w1-1", "EX-1", "Model 1", status = "completed"))),
                OrchestratorWaveSummary(wave = 2, kind = "execute", dispatches = listOf(OrchestratorDispatchSummary("w2-2", "EX-2", "Model 2", status = "completed"))),
                OrchestratorWaveSummary(wave = 3, kind = "refine", dispatches = listOf(OrchestratorDispatchSummary("w3-3", "EX-3", "Model 3", status = "completed"))),
                OrchestratorWaveSummary(wave = 4, kind = "verify", dispatches = listOf(OrchestratorDispatchSummary("w4-4", "EX-4", "Model 4", status = "running"))),
            ),
        )
        val priorLayout = computeLiveFlowLayout(fourWavePriorRun, widthPx = 640f)
        assertEquals(1, priorLayout.hiddenPriorWaves)
        assertEquals(listOf("EX-1"), priorLayout.priorWaveOnlyExecutors.map { it.callsign })
        assertTrue(priorLayout.standbyExecutors.isEmpty())
    }

    @Test
    fun `computeLiveFlowLayout emits ZERO synthetic wave-to-wave edges without real artifact lineage`() {
        val roster = listOf(
            OrchestratorExecutorSummary("k1", "EX-1", "Model 1"),
            OrchestratorExecutorSummary("k2", "EX-2", "Model 2"),
        )
        val runWithoutDeps = OrchestratorRunSummary(
            runId = "r-no-synth",
            status = "running",
            phase = "executing",
            wave = 3,
            maxWaves = 3,
            executors = roster,
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "dispatch",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("w1-a", "EX-1", status = "completed"),
                        OrchestratorDispatchSummary("w1-b", "EX-2", status = "completed"),
                    ),
                ),
                OrchestratorWaveSummary(
                    wave = 2,
                    kind = "verify",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("w2-a", "EX-1", status = "completed"),
                        OrchestratorDispatchSummary("w2-b", "EX-2", status = "completed"),
                    ),
                ),
                OrchestratorWaveSummary(
                    wave = 3,
                    kind = "refine",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("w3-a", "EX-1", status = "running"),
                    ),
                ),
            ),
        )

        val layout = computeLiveFlowLayout(runWithoutDeps, widthPx = 640f)
        // Only lead -> wave 0 and last-wave -> synthesis edges may exist; NO wave-to-wave edges may be fabricated
        val waveToWaveEdges = layout.edges.filter { edge ->
            edge.edgeKind != FlowEdgeKind.LEAD && edge.edgeKind != FlowEdgeKind.SYNTH
        }
        assertTrue(
            "Expected zero synthetic wave-to-wave edges without dependsOnArtifacts/verifyArtifactId, got $waveToWaveEdges",
            waveToWaveEdges.isEmpty(),
        )
        assertTrue(layout.edges.any { it.edgeKind == FlowEdgeKind.LEAD })
        assertTrue(layout.edges.any { it.edgeKind == FlowEdgeKind.SYNTH })
    }

    @Test
    fun `computeLiveFlowLayout renders real data, verify, abortedStale, and faultLine tension arcs`() {
        val roster = listOf(
            OrchestratorExecutorSummary("k1", "EX-1", "Model 1"),
            OrchestratorExecutorSummary("k2", "EX-2", "Model 2"),
        )
        val run = OrchestratorRunSummary(
            runId = "r-truthful-graph",
            status = "running",
            phase = "synthesizing",
            wave = 2,
            maxWaves = 3,
            executors = roster,
            claimPool = OrchestratorClaimPoolSummary(
                effectiveIndependentFamilies = 2,
                faultLines = listOf(
                    OrchestratorFaultLineSummary(
                        faultLineId = "fl-1",
                        topic = "auth-token",
                        opposingArtifactIds = listOf("art-1", "art-2"),
                        severity = "high",
                        status = "open",
                    ),
                ),
            ),
            hypotheses = listOf(
                OrchestratorHypothesisSummary(
                    id = "h1",
                    statement = "Contested timeout hypothesis",
                    status = "falsified",
                    supportingArtifacts = listOf("art-1"),
                    challengingArtifacts = listOf("art-2"),
                ),
            ),
            synthesisCoherence = OrchestratorSynthesisCoherenceSummary(
                passed = false,
                fragmentationRiskScore = 0.72,
                unresolvedFaultLinesCount = 1,
                repaired = false,
            ),
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "execute",
                    dispatches = listOf(
                        OrchestratorDispatchSummary("w1-1", "EX-1", status = "completed", artifactId = "art-1"),
                        OrchestratorDispatchSummary("w1-2", "EX-2", status = "completed", artifactId = "art-2"),
                    ),
                ),
                OrchestratorWaveSummary(
                    wave = 2,
                    kind = "verify",
                    dispatches = listOf(
                        OrchestratorDispatchSummary(
                            dispatchId = "w2-1",
                            callsign = "EX-1",
                            status = "completed",
                            dependsOnArtifacts = listOf("art-1"),
                            verifyArtifactId = "art-2",
                        ),
                        OrchestratorDispatchSummary(
                            dispatchId = "w2-2",
                            callsign = "EX-2",
                            status = "failed",
                            abortedStale = true,
                            dependsOnArtifacts = listOf("art-2"),
                        ),
                    ),
                ),
            ),
        )

        val layout = computeLiveFlowLayout(run, widthPx = 640f)
        assertTrue(layout.edges.any { it.sourceDispatchId == "w1-1" && it.targetDispatchId == "w2-1" && it.key.startsWith("dep-w1-1-w2-1") })
        assertTrue(layout.edges.any { it.edgeKind == FlowEdgeKind.VERIFY && it.key.startsWith("verify-w1-2-w2-1") })
        assertTrue(layout.edges.any { it.state == FlowEdgeState.STALE && it.key.startsWith("dep-w1-2-w2-2") })
        assertTrue(layout.faultLineArcs.any { it.topic == "auth-token" })
        assertTrue(layout.faultLineArcs.any { it.isFalsified })

        val tamperedRun = OrchestratorRunSummary(
            runId = "r-tampered-harbor",
            status = "failed",
            harborSummary = OrchestratorHarborSummary(
                stage = "E_strict",
                status = "passed",
                passedTests = 10,
                executedTests = 10,
                tamperedPaths = listOf("apps/android/build.gradle.kts"),
            ),
        )
        assertEquals("Tampered", RunMonitorFormatters.harborStatusLabel(tamperedRun))
        val tamperedKpi = buildRunKpiCells(tamperedRun).first { it.key == "harbor" }
        assertEquals("Tampered", tamperedKpi.value)
        assertEquals(RunTone.NEGATIVE, tamperedKpi.tone)
        assertTrue(tamperedKpi.sub.startsWith("TAMPERED (1)"))
    }

    private fun compositeOver(foreground: Color, background: Color): Color {
        val a = foreground.alpha
        val invA = 1f - a
        return Color(
            red = foreground.red * a + background.red * invA,
            green = foreground.green * a + background.green * invA,
            blue = foreground.blue * a + background.blue * invA,
            alpha = 1f,
        )
    }

    private fun relativeLuminance(color: Color): Double {
        fun linearize(channel: Float): Double {
            val c = channel.toDouble()
            return if (c <= 0.04045) c / 12.92 else ((c + 0.055) / 1.055).pow(2.4)
        }
        return 0.2126 * linearize(color.red) +
            0.7152 * linearize(color.green) +
            0.0722 * linearize(color.blue)
    }

    private fun contrastRatio(foreground: Color, background: Color): Double {
        val l1 = relativeLuminance(foreground)
        val l2 = relativeLuminance(background)
        val lighter = max(l1, l2)
        val darker = min(l1, l2)
        return (lighter + 0.05) / (darker + 0.05)
    }
}
