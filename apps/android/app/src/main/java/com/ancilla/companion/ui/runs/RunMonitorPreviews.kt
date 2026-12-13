package com.ancilla.companion.ui.runs

import android.content.res.Configuration
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewFontScale
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.model.OrchestratorBudgetSummary
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorHarborSummary
import com.ancilla.companion.core.model.OrchestratorLeadSummary
import com.ancilla.companion.core.model.OrchestratorResilienceSummary
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.network.ConnectionSnapshot
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaColors

internal object RunMonitorPreviewFixtures {
    private val sixAgentRoster = listOf(
        OrchestratorExecutorSummary("e1", "Forge", "Gemini 2.5 Pro", "gemini", "cloud", "workspace-write"),
        OrchestratorExecutorSummary("e2", "Sentinel", "MedGemma 27B", "api", "tailnet", "visual", hasVision = true),
        OrchestratorExecutorSummary("e3", "Verifier", "Local Qwen3 32B", "api", "local", "read-only"),
        OrchestratorExecutorSummary("e4", "Reasoner", "Claude Sonnet 4.5", "anthropic", "cloud", "pure-inference"),
        OrchestratorExecutorSummary("e5", "Auditor", "GPT-5 Codex", "openai", "cloud", "read-only"),
        OrchestratorExecutorSummary("e6", "Probe", "Qwen3 Coder", "api", "local", "workspace-write"),
    )

    val liveMultiWaveRun = OrchestratorRunSummary(
        runId = "orch_live_multi_01",
        sessionId = "sess_1",
        sessionTitle = "Ancilla Android Parity",
        status = "running",
        phase = "verifying",
        prompt = "Upgrade Android Run Monitor to multi-wave Emergence Flow, PhaseRail, balanced KpiStrip, and ArtifactInspector with full WCAG AA Dark/Light contrast.",
        wave = 3,
        maxWaves = 4,
        topologyName = "Adversarial Cross-Verification",
        strategy = "adaptive",
        lead = OrchestratorLeadSummary("Gemini 2.5 Pro", "gemini", "cloud"),
        executors = sixAgentRoster,
        waves = listOf(
            OrchestratorWaveSummary(
                wave = 1,
                kind = "dispatch",
                goal = "Scaffold theme-aligned conduits, PhaseRail capsules, and KpiStrip cells",
                dispatches = listOf(
                    OrchestratorDispatchSummary("d1", "Forge", "Gemini 2.5 Pro", "workspace-write", "completed", "Implemented RunProgressConduit and KpiStrip grid", 8, "verified"),
                    OrchestratorDispatchSummary("d2", "Probe", "Qwen3 Coder", "workspace-write", "completed", "Wired multi-wave flow canvas layout", 5, "verified"),
                ),
            ),
            OrchestratorWaveSummary(
                wave = 2,
                kind = "execute",
                goal = "Implement non-colliding switching vias and Timeline gutter compaction",
                dispatches = listOf(
                    OrchestratorDispatchSummary("d3", "Forge", "Gemini 2.5 Pro", "workspace-write", "completed", "Added 45/135 hatch lanes and WaveConnectorBeam", 6, "verified"),
                    OrchestratorDispatchSummary("d4", "Sentinel", "MedGemma 27B", "visual", "completed", "Captured 360dp Light & Dark layout inspection", 4, "verified"),
                    OrchestratorDispatchSummary("d5", "Reasoner", "Claude Sonnet 4.5", "pure-inference", "completed", "Audited WCAG AA text contrast tokens", 2, "verified"),
                ),
            ),
            OrchestratorWaveSummary(
                wave = 3,
                kind = "verify",
                goal = "Independent cross-family verification & Harbor E_strict parity check",
                dispatches = listOf(
                    OrchestratorDispatchSummary("d6", "Verifier", "Local Qwen3 32B", "read-only", "running", "Running RunMonitorParityTest across 5-cell and 6-cell KPI partitions...", 4),
                    OrchestratorDispatchSummary("d7", "Auditor", "GPT-5 Codex", "read-only", "completed", "Verified zero legacy palette tokens remain", 3, "verified"),
                    OrchestratorDispatchSummary("d8", "Sentinel", "MedGemma 27B", "visual", "queued", "Queued for final 200% font-scale render check", 0),
                ),
            ),
        ),
        synergiesTriggered = listOf("Adversarial Cross-Verification", "Hybrid Cloud-Local", "Multimodal Vision"),
        convergence = OrchestratorConvergenceSummary(
            score = 88.0,
            status = "converging",
            recommendation = "ready-to-synthesize",
            verificationCoverage = 0.92,
            agreementScore = 0.90,
            diversityScore = 0.85,
            certaintyScore = 0.91,
            missionCoverage = 0.94,
            unresolvedContradictions = 0,
            openUncertainties = 1,
        ),
        resilience = OrchestratorResilienceSummary(
            stateEpoch = 2,
            activeRegime = "coordinated-team",
            validUnderLatestState = true,
            recoveryCount = 1,
            hedgeDriftSuspended = false,
        ),
        txnMode = "git-worktree",
        harborSummary = OrchestratorHarborSummary(
            stage = "E_strict",
            status = "passed",
            passedTests = 24,
            executedTests = 24,
            baselineTests = 24,
            hostEscapeDetected = false,
            durationMs = 3_840L,
        ),
        budgetLedger = OrchestratorBudgetSummary(
            totalTokens = 18_450L,
            estimatedCostUsd = 0.024,
            maxTotalTokens = 60_000L,
            maxCostUsd = 0.25,
            exceeded = false,
        ),
        createdAt = "2026-12-12T19:40:00Z",
        startedAt = "2026-12-12T19:40:05Z",
        endedAt = "2026-12-12T19:42:19Z",
    )

    val failedHostEscapeRun = OrchestratorRunSummary(
        runId = "orch_failed_escape_02",
        sessionId = "sess_2",
        sessionTitle = "Harbor Isolation Regression",
        status = "failed",
        phase = "verifying",
        prompt = "Run untrusted migration script inside Harbor E_strict sandbox and validate host-write isolation.",
        wave = 2,
        maxWaves = 3,
        topologyName = "Hedged Dual-Verify",
        strategy = "resilient",
        lead = OrchestratorLeadSummary("Claude Sonnet 4.5", "anthropic", "cloud"),
        executors = sixAgentRoster.take(4),
        waves = listOf(
            OrchestratorWaveSummary(
                wave = 1,
                kind = "dispatch",
                goal = "Prepare sandbox workspace patch",
                dispatches = listOf(
                    OrchestratorDispatchSummary("f1", "Forge", "Gemini 2.5 Pro", "workspace-write", "completed", "Wrote candidate migration patch", 4, "verified"),
                ),
            ),
            OrchestratorWaveSummary(
                wave = 2,
                kind = "verify",
                goal = "Validate Harbor isolation boundary",
                dispatches = listOf(
                    OrchestratorDispatchSummary(
                        dispatchId = "f2",
                        callsign = "Verifier",
                        displayLabel = "Local Qwen3 32B",
                        mode = "read-only",
                        status = "failed",
                        activity = "Detected unauthorized write attempt outside worktree root",
                        toolCalls = 5,
                        verdict = "contradicted",
                        error = "Harbor E_strict aborted run: host escape detected at /etc/ancilla-probe",
                    ),
                    OrchestratorDispatchSummary(
                        dispatchId = "f3",
                        callsign = "Sentinel",
                        displayLabel = "MedGemma 27B",
                        mode = "visual",
                        status = "timed_out",
                        activity = "Verification timed out awaiting lock release",
                        toolCalls = 1,
                        error = "Timed out after 45s",
                    ),
                ),
            ),
        ),
        synergiesTriggered = listOf("Harbor Strict Guard"),
        convergence = OrchestratorConvergenceSummary(
            score = 34.0,
            status = "diverging",
            recommendation = "abort-and-repair",
            verificationCoverage = 0.50,
            agreementScore = 0.25,
            diversityScore = 0.75,
            certaintyScore = 0.40,
            missionCoverage = 0.35,
            unresolvedContradictions = 2,
            openUncertainties = 3,
        ),
        resilience = OrchestratorResilienceSummary(
            stateEpoch = 3,
            activeRegime = "repair-isolated",
            validUnderLatestState = false,
            recoveryCount = 2,
            hedgeDriftSuspended = true,
        ),
        txnMode = "degraded-in-place",
        harborSummary = OrchestratorHarborSummary(
            stage = "E_strict",
            status = "passed",
            passedTests = 12,
            executedTests = 14,
            baselineTests = 14,
            hostEscapeDetected = true,
            durationMs = 6_120L,
        ),
        budgetLedger = OrchestratorBudgetSummary(
            totalTokens = 44_900L,
            estimatedCostUsd = 0.165,
            maxTotalTokens = 40_000L,
            maxCostUsd = 0.15,
            exceeded = true,
        ),
        failure = "Run halted by Harbor E_strict: host escape detected during Wave 2 verification in degraded-in-place mode.",
        createdAt = "2026-12-12T18:10:00Z",
        startedAt = "2026-12-12T18:10:02Z",
        endedAt = "2026-12-12T18:11:48Z",
    )

    val completedLongSynthesisRun = OrchestratorRunSummary(
        runId = "orch_done_synth_03",
        sessionId = "sess_1",
        sessionTitle = "Theme Token Migration",
        status = "completed",
        phase = "done",
        prompt = "Audit AMAZONIA WORKS token parity across Compose surfaces and verify WCAG AA contrast.",
        wave = 2,
        maxWaves = 2,
        topologyName = "Coordinated Team",
        strategy = "adaptive",
        lead = OrchestratorLeadSummary("Gemini 2.5 Pro", "gemini", "cloud"),
        executors = sixAgentRoster.take(3),
        waves = listOf(
            OrchestratorWaveSummary(
                wave = 1,
                kind = "dispatch",
                goal = "Inspect color tokens",
                dispatches = listOf(
                    OrchestratorDispatchSummary("c1", "Forge", "Gemini 2.5 Pro", "workspace-write", "completed", "Mapped all surface and text tokens", 5, "verified"),
                ),
            ),
            OrchestratorWaveSummary(
                wave = 2,
                kind = "verify",
                goal = "Confirm contrast ratios",
                dispatches = listOf(
                    OrchestratorDispatchSummary("c2", "Verifier", "Local Qwen3 32B", "read-only", "completed", "All 28 text/surface pairs >= 4.5:1", 3, "approved"),
                ),
            ),
        ),
        synergiesTriggered = listOf("Dual-Model Consensus"),
        convergence = OrchestratorConvergenceSummary(
            score = 96.0,
            status = "converged",
            recommendation = "complete",
            verificationCoverage = 1.0,
            agreementScore = 0.96,
            diversityScore = 0.88,
            missionCoverage = 1.0,
        ),
        txnMode = "nongit-shadow",
        harborSummary = OrchestratorHarborSummary(
            stage = "E_strict",
            status = "passed",
            passedTests = 18,
            executedTests = 18,
            baselineTests = 18,
            durationMs = 2_400L,
        ),
        budgetLedger = OrchestratorBudgetSummary(totalTokens = 8_120L, estimatedCostUsd = 0.009),
        synthesisPreview = buildString {
            appendLine("1. Surface Hierarchy: Migrated all cards to LocalAncillaColors.current with ancillaCanvasGlow and specular top hairlines.")
            appendLine("2. Contrast Audit: Replaced every bare accent text color with *Text tokens (brandText, cyberText, warnText, dangerText, okText) achieving >= 4.5:1 across Dark and Light themes.")
            appendLine("3. Flow & Telemetry: Implemented multi-wave Lead -> Wave 1..3 -> Emergence Synthesis with non-colliding 11dp diamond switching vias, PhaseRail wave beacons, balanced KPI partitions, and compacted Wave Sequence Timeline.")
            appendLine("4. Inspection & Accessibility: Added 48dp minimum touch targets across every chip, accordion, node, and copy button plus ArtifactInspectorSheet.")
        },
        createdAt = "2026-12-12T17:00:00Z",
        startedAt = "2026-12-12T17:00:02Z",
        endedAt = "2026-12-12T17:01:22Z",
    )

    val liveMultiWaveState: CompanionUiState = PreviewFixtures.runsActiveState.copy(
        orchestratorRuns = listOf(liveMultiWaveRun),
    )

    val failedState: CompanionUiState = PreviewFixtures.runsActiveState.copy(
        orchestratorRuns = listOf(failedHostEscapeRun),
    )

    val historyCollapsedState: CompanionUiState = PreviewFixtures.runsActiveState.copy(
        orchestratorRuns = listOf(
            completedLongSynthesisRun,
            failedHostEscapeRun,
            completedLongSynthesisRun.copy(runId = "orch_old_04", status = "cancelled", phase = "done", prompt = "Earlier cancelled exploration"),
        ),
    )

    val emptyOfflineState: CompanionUiState = PreviewFixtures.runsActiveState.copy(
        connection = ConnectionSnapshot(mode = ConnectionMode.OFFLINE),
        orchestratorRuns = emptyList(),
    )
}

@Preview(
    name = "Run Monitor Live Multi-Wave - Dark (360dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenLiveMultiWaveDarkPreview() {
    AncillaTheme(darkTheme = true) {
        RunsScreen(
            state = RunMonitorPreviewFixtures.liveMultiWaveState,
            onRefreshRuns = {},
        )
    }
}

@Preview(
    name = "Run Monitor Live Multi-Wave - Light (360dp)",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenLiveMultiWaveLightPreview() {
    AncillaTheme(darkTheme = false) {
        RunsScreen(
            state = RunMonitorPreviewFixtures.liveMultiWaveState,
            onRefreshRuns = {},
        )
    }
}

@Preview(
    name = "Run Monitor Standard Width - Dark (412dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 412,
    heightDp = 915,
)
@Composable
private fun RunsScreenStandardWidthDarkPreview() {
    AncillaTheme(darkTheme = true) {
        RunsScreen(
            state = RunMonitorPreviewFixtures.liveMultiWaveState,
            onRefreshRuns = {},
        )
    }
}

@Preview(
    name = "Run Monitor Timeline & Resilience - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenTimelineAndResiliencePreview() {
    AncillaTheme(darkTheme = true) {
        RunsScreenContent(
            state = RunMonitorPreviewFixtures.liveMultiWaveState,
            onRefreshRuns = {},
            initialTimelineOpen = true,
        )
    }
}

@Preview(
    name = "Run Monitor Failed & Host Escape - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenFailedHostEscapeDarkPreview() {
    AncillaTheme(darkTheme = true) {
        RunsScreenContent(
            state = RunMonitorPreviewFixtures.failedState,
            onRefreshRuns = {},
            initialTimelineOpen = true,
        )
    }
}

@Preview(
    name = "Run Monitor Failed & Host Escape - Light",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenFailedHostEscapeLightPreview() {
    AncillaTheme(darkTheme = false) {
        RunsScreenContent(
            state = RunMonitorPreviewFixtures.failedState,
            onRefreshRuns = {},
            initialTimelineOpen = true,
        )
    }
}

@Preview(
    name = "Run Monitor History Collapsed & Synthesis - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenHistoryCollapsedPreview() {
    AncillaTheme(darkTheme = true) {
        RunsScreen(
            state = RunMonitorPreviewFixtures.historyCollapsedState,
            onRefreshRuns = {},
        )
    }
}

@Preview(
    name = "Run Monitor Empty Offline - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenEmptyOfflinePreview() {
    AncillaTheme(darkTheme = true) {
        RunsScreen(
            state = RunMonitorPreviewFixtures.emptyOfflineState,
            onRefreshRuns = {},
        )
    }
}

@Preview(
    name = "Run Monitor Artifact Inspector Open - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenInspectorSheetOpenPreview() {
    AncillaTheme(darkTheme = true) {
        val colors = LocalAncillaColors.current
        val run = RunMonitorPreviewFixtures.liveMultiWaveRun
        val ctx = findDispatchInspectorContext(run, "d6")!!
        Box(modifier = Modifier.fillMaxSize()) {
            RunsScreenContent(
                state = RunMonitorPreviewFixtures.liveMultiWaveState,
                onRefreshRuns = {},
            )
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.56f)),
            ) {
                Surface(
                    color = colors.bgRaised,
                    shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                        .border(
                            1.dp,
                            colors.borderStrong,
                            RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
                        )
                        .padding(top = 8.dp),
                ) {
                    ArtifactInspectorSheetBody(
                        context = ctx,
                        onClose = {},
                        colors = colors,
                    )
                }
            }
        }
    }
}

@PreviewFontScale
@Preview(
    name = "Run Monitor Font Scale - Dark (360dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 820,
)
@Composable
private fun RunsScreenFontScalePreview() {
    AncillaTheme(darkTheme = true) {
        RunsScreen(
            state = RunMonitorPreviewFixtures.liveMultiWaveState,
            onRefreshRuns = {},
        )
    }
}

@PreviewFontScale
@Preview(
    name = "Emergence Flow & Timeline - Dark (412dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 412,
)
@Composable
private fun RunsFlowAndTimelineDarkPreview() {
    AncillaTheme(darkTheme = true) {
        val colors = LocalAncillaColors.current
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .ancillaCanvasGlow(isDark = true, colors = colors)
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            OrchestratorLiveFlowPanel(
                run = RunMonitorPreviewFixtures.liveMultiWaveRun,
                selectedDispatchId = "d6",
                onSelectDispatch = {},
                colors = colors,
            )
            RunTimelinePanel(
                run = RunMonitorPreviewFixtures.liveMultiWaveRun,
                expanded = true,
                onToggleExpanded = {},
                colors = colors,
            )
            RunTimelinePanel(
                run = RunMonitorPreviewFixtures.failedHostEscapeRun,
                expanded = true,
                onToggleExpanded = {},
                colors = colors,
            )
        }
    }
}

@Preview(
    name = "Emergence Flow & Timeline - Light (412dp)",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 412,
    heightDp = 760,
)
@Composable
private fun RunsFlowAndTimelineLightPreview() {
    AncillaTheme(darkTheme = false) {
        val colors = LocalAncillaColors.current
        Column(
            modifier = Modifier
                .fillMaxSize()
                .ancillaCanvasGlow(isDark = false, colors = colors)
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            OrchestratorLiveFlowPanel(
                run = RunMonitorPreviewFixtures.liveMultiWaveRun,
                selectedDispatchId = "d6",
                onSelectDispatch = {},
                colors = colors,
            )
            RunTimelinePanel(
                run = RunMonitorPreviewFixtures.liveMultiWaveRun,
                expanded = true,
                onToggleExpanded = {},
                colors = colors,
            )
            RunTimelinePanel(
                run = RunMonitorPreviewFixtures.failedHostEscapeRun,
                expanded = true,
                onToggleExpanded = {},
                colors = colors,
            )
        }
    }
}
