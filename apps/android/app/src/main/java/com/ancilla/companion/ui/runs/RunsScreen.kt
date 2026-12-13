package com.ancilla.companion.ui.runs

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountTree
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaPalette
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaExtendedColors
import java.util.Locale

@Composable
fun RunsScreen(
    state: CompanionUiState,
    onRefreshRuns: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val liveCount = state.orchestratorRuns.count { it.isLive }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "runs_header") {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                    Text(
                        text = "Run Monitor",
                        style = MaterialTheme.typography.headlineSmall,
                        color = MaterialTheme.colorScheme.onBackground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = when {
                            liveCount > 0 -> "$liveCount active · ${state.orchestratorRuns.size} orchestrated runs"
                            state.orchestratorRuns.isNotEmpty() -> "${state.orchestratorRuns.size} recent orchestrated runs"
                            state.connection.mode == ConnectionMode.OFFLINE -> "Connect to desktop to stream live runs"
                            else -> "Multi-model CALM-V orchestrator telemetry"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (liveCount > 0) AncillaPalette.BioEmerald else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                IconButton(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                        onRefreshRuns()
                    },
                    enabled = !state.runsBusy && state.connection.mode != ConnectionMode.OFFLINE,
                ) {
                    if (state.runsBusy) {
                        CircularProgressIndicator(
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(18.dp),
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Default.Refresh,
                            contentDescription = "Refresh orchestrator runs",
                        )
                    }
                }
            }
        }

        if (state.orchestratorRuns.isEmpty()) {
            item(key = "runs_empty") {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    shape = MaterialTheme.shapes.large,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Default.Hub,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(22.dp),
                            )
                            Text(
                                text = "No Orchestrator runs yet",
                                style = MaterialTheme.typography.titleMedium,
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                        }
                        Text(
                            text = "Start a multi-model Orchestrator run on Ancilla Desktop to follow bilateral Lead-to-Specialist wave dispatch, cross-family verification, Harbor E_strict checks, and convergence live from your phone.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }

        itemsIndexed(
            items = state.orchestratorRuns,
            key = { _, run -> "orch-${run.runId}" },
        ) { index, run ->
            OrchestratorRunCard(
                run = run,
                initiallyExpanded = run.isLive || index == 0,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OrchestratorRunCard(
    run: OrchestratorRunSummary,
    initiallyExpanded: Boolean,
) {
    val extended = LocalAncillaExtendedColors.current
    val inspection = LocalInspectionMode.current
    var expanded by remember(run.runId) { mutableStateOf(initiallyExpanded) }

    val pulseAlpha = if (run.isLive && !inspection) {
        val transition = rememberInfiniteTransition(label = "run_card_glow")
        val a by transition.animateFloat(
            initialValue = 0.35f,
            targetValue = 0.92f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1600, easing = LinearEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "run_border_alpha",
        )
        a
    } else {
        0.45f
    }

    val statusStyle = runStatusStyle(run.status, extended.amberWarning)
    val borderColor = when {
        run.isLive -> AncillaPalette.BioEmerald.copy(alpha = pulseAlpha)
        run.status.equals("failed", ignoreCase = true) -> MaterialTheme.colorScheme.error.copy(alpha = 0.55f)
        else -> MaterialTheme.colorScheme.outlineVariant
    }

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        border = BorderStroke(if (run.isLive) 1.5.dp else 1.dp, borderColor),
        modifier = Modifier
            .fillMaxWidth()
            .animateContentSize(AncillaMotion.SpatialGentleSize),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // Top Header Row
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded },
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.Top,
            ) {
                Column(
                    modifier = Modifier.weight(1f).padding(end = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        StatusChip(
                            label = statusStyle.label,
                            dotColor = statusStyle.accent,
                            containerColor = statusStyle.container,
                            contentColor = statusStyle.accent,
                        )
                        RunMicroChip(
                            text = humanPhase(run.phase),
                            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                            contentColor = MaterialTheme.colorScheme.primary,
                        )
                        RunMicroChip(
                            text = run.topologyName,
                            containerColor = MaterialTheme.colorScheme.secondaryContainer,
                            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                        )
                        run.txnBadgeLabel()?.let { txnLabel ->
                            RunMicroChip(
                                text = txnLabel,
                                containerColor = MaterialTheme.colorScheme.tertiaryContainer,
                                contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
                            )
                        }
                    }

                    Text(
                        text = run.prompt.ifBlank { "Orchestrated run ${run.runId.take(8)}" },
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = if (expanded) 5 else 2,
                        overflow = TextOverflow.Ellipsis,
                    )

                    run.sessionTitle?.takeIf { it.isNotBlank() }?.let { title ->
                        Text(
                            text = "Thread: $title · ${run.strategy}",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                Icon(
                    imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                    contentDescription = if (expanded) "Collapse run" else "Expand run",
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(22.dp),
                )
            }

            // Proportional Emerald-Cyan Progress Conduit
            val waveProgress = computeRunProgress(run)
            RunProgressConduit(
                progress = waveProgress,
                isLive = run.isLive,
                isFailed = run.status.equals("failed", ignoreCase = true),
            )

            // Bilateral Lead -> Specialist Synaptic Flow Visualization
            if (run.executors.isNotEmpty()) {
                OrchestratorTopologyPanel(run = run)
            }

            // Symmetrical Telemetry KPI Grid
            RunKpiGrid(run = run)

            // Synergy Badges
            if (run.synergiesTriggered.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    for (syn in run.synergiesTriggered.take(6)) {
                        RunMicroChip(
                            text = syn,
                            containerColor = AncillaPalette.BioEmerald.copy(alpha = 0.14f),
                            contentColor = AncillaPalette.BioEmerald,
                        )
                    }
                }
            }

            // Failure banner if present
            run.failure?.takeIf { it.isNotBlank() }?.let { err ->
                Surface(
                    color = MaterialTheme.colorScheme.errorContainer,
                    shape = MaterialTheme.shapes.small,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.5f)),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = err,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onErrorContainer,
                        modifier = Modifier.padding(10.dp),
                    )
                }
            }

            // Expandable Waves, Specialist Dispatches, and Synthesis Preview
            AnimatedVisibility(
                visible = expanded,
                enter = fadeIn() + expandVertically(),
                exit = fadeOut() + shrinkVertically(),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (run.waves.isNotEmpty()) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        Text(
                            text = "Waves & Specialist Dispatches",
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.primary,
                        )
                        run.waves.forEachIndexed { wIdx, wave ->
                            val isLatestWave = wIdx == run.waves.lastIndex
                            val hasActiveOrFailed = wave.dispatches.any { d ->
                                d.status.equals("running", ignoreCase = true) ||
                                    d.status.equals("failed", ignoreCase = true) ||
                                    d.status.equals("timed_out", ignoreCase = true)
                            }
                            WaveDetailCard(
                                wave = wave,
                                defaultCollapsed = run.waves.size > 1 && !isLatestWave && !hasActiveOrFailed,
                            )
                        }
                    }

                    run.synthesisPreview?.takeIf { it.isNotBlank() }?.let { preview ->
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceContainerLowest,
                            shape = MaterialTheme.shapes.small,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(10.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = "Lead Synthesis Preview",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = AncillaPalette.BioEmerald,
                                )
                                Text(
                                    text = preview,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    maxLines = 8,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OrchestratorTopologyPanel(run: OrchestratorRunSummary) {
    val inspection = LocalInspectionMode.current
    val pulseT = if (run.isLive && !inspection) {
        val transition = rememberInfiniteTransition(label = "synaptic_flow")
        val p by transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1900, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "synaptic_packet_t",
        )
        p
    } else {
        0.5f
    }

    val visibleExecutors = run.executors.take(5)
    val overflowCount = (run.executors.size - visibleExecutors.size).coerceAtLeast(0)
    val latestDispatchByCallsign = remember(run.waves) {
        val map = LinkedHashMap<String, OrchestratorDispatchSummary>()
        for (w in run.waves) {
            for (d in w.dispatches) {
                map[d.callsign] = d
            }
        }
        map
    }

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        shape = MaterialTheme.shapes.medium,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.weight(1f).padding(end = 8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.AccountTree,
                        contentDescription = null,
                        tint = AncillaPalette.BioEmerald,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        text = "Lead: ${run.lead.displayLabel}",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                RunMicroChip(
                    text = "${run.lead.locality.uppercase(Locale.US)} · ${run.executors.size} spec",
                    containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                    contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            // Bilateral Lead -> Specialist Synaptic Flow Canvas
            val canvasHeight = (44 + visibleExecutors.size * 14).coerceIn(66, 122).dp
            val tracePath = remember { Path() }
            val diamondPath = remember { Path() }

            Canvas(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(canvasHeight),
            ) {
                val w = size.width
                val h = size.height
                val leadPt = Offset(w * 0.14f, h * 0.5f)
                val execX = w * 0.86f
                val count = visibleExecutors.size.coerceAtLeast(1)

                // Lead ambient aura
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            AncillaPalette.BioEmerald.copy(alpha = 0.42f),
                            AncillaPalette.LuminousCyan.copy(alpha = 0.14f),
                            Color.Transparent,
                        ),
                        center = leadPt,
                        radius = 22.dp.toPx(),
                    ),
                    radius = 22.dp.toPx(),
                    center = leadPt,
                )

                visibleExecutors.forEachIndexed { idx, exec ->
                    val frac = if (count == 1) 0.5f else (idx.toFloat() / (count - 1).toFloat())
                    val targetY = h * (0.18f + frac * 0.64f)
                    val targetPt = Offset(execX, targetY)
                    val modeColor = executionModeColor(exec.mode)
                    val dispatch = latestDispatchByCallsign[exec.callsign]
                    val isDispatchRunning = dispatch?.status.equals("running", ignoreCase = true) ||
                        (run.isLive && dispatch == null)
                    val isDispatchFailed = dispatch?.status.equals("failed", ignoreCase = true) ||
                        dispatch?.status.equals("timed_out", ignoreCase = true)
                    val traceColor = if (isDispatchFailed) AncillaPalette.CoralRed else modeColor

                    val c1 = Offset(w * 0.44f, leadPt.y)
                    val c2 = Offset(w * 0.56f, targetPt.y)

                    tracePath.rewind()
                    tracePath.moveTo(leadPt.x, leadPt.y)
                    tracePath.cubicTo(c1.x, c1.y, c2.x, c2.y, targetPt.x, targetPt.y)

                    drawPath(
                        path = tracePath,
                        color = traceColor.copy(alpha = if (isDispatchRunning) 0.72f else 0.34f),
                        style = Stroke(
                            width = if (isDispatchRunning) 2.dp.toPx() else 1.25.dp.toPx(),
                            cap = StrokeCap.Round,
                        ),
                    )

                    // Staggered midpoint transistor gate diamond (prevents via overlap at >=3 traces)
                    val gateT = if (count >= 3) {
                        if (idx % 2 == 0) 0.44f else 0.56f
                    } else {
                        0.5f
                    }
                    val mid = cubicPoint(leadPt, c1, c2, targetPt, gateT)
                    val gateR = 3.2.dp.toPx()
                    diamondPath.rewind()
                    diamondPath.moveTo(mid.x, mid.y - gateR)
                    diamondPath.lineTo(mid.x + gateR, mid.y)
                    diamondPath.lineTo(mid.x, mid.y + gateR)
                    diamondPath.lineTo(mid.x - gateR, mid.y)
                    diamondPath.close()
                    drawPath(path = diamondPath, color = traceColor.copy(alpha = 0.85f))

                    // Animated photonic impulse packet for live dispatches
                    if (run.isLive) {
                        val packetT = (pulseT + idx * 0.21f) % 1f
                        val packetPt = cubicPoint(leadPt, c1, c2, targetPt, packetT)
                        drawCircle(
                            color = Color(0xFFF0FDFA),
                            radius = 2.8.dp.toPx(),
                            center = packetPt,
                        )
                        drawCircle(
                            color = traceColor.copy(alpha = 0.45f),
                            radius = 6.dp.toPx(),
                            center = packetPt,
                        )
                    }

                    // Specialist terminal node
                    drawCircle(
                        color = traceColor.copy(alpha = 0.22f),
                        radius = 8.dp.toPx(),
                        center = targetPt,
                    )
                    drawCircle(
                        color = traceColor,
                        radius = 4.2.dp.toPx(),
                        center = targetPt,
                    )
                }

                // Lead nucleus double ring
                drawCircle(
                    color = AncillaPalette.BioEmerald,
                    radius = 9.5.dp.toPx(),
                    center = leadPt,
                    style = Stroke(width = 1.8.dp.toPx()),
                )
                drawCircle(
                    color = Color(0xFFF0FDFA),
                    radius = 4.2.dp.toPx(),
                    center = leadPt,
                )
            }

            // Executor chips with locality, execution mode, and vision markers
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                for (exec in visibleExecutors) {
                    ExecutorChip(
                        executor = exec,
                        dispatch = latestDispatchByCallsign[exec.callsign],
                    )
                }
                if (overflowCount > 0) {
                    RunMicroChip(
                        text = "+$overflowCount more",
                        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

@Composable
private fun ExecutorChip(
    executor: OrchestratorExecutorSummary,
    dispatch: OrchestratorDispatchSummary?,
) {
    val modeColor = executionModeColor(executor.mode)
    val label = executor.displayLabel.ifBlank { executor.callsign.ifBlank { executor.agentKey } }
    Surface(
        color = modeColor.copy(alpha = 0.12f),
        shape = MaterialTheme.shapes.extraSmall,
        border = BorderStroke(1.dp, modeColor.copy(alpha = 0.35f)),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(modeColor),
            )
            Text(
                text = buildString {
                    append(label.take(24))
                    append(" · ")
                    append(shortMode(executor.mode))
                    if (RunMonitorFormatters.isNonCloudLocality(executor.locality)) {
                        append(" · ")
                        append(executor.locality)
                    }
                    dispatch?.verdict?.takeIf { it.isNotBlank() }?.let { v ->
                        append(" · ")
                        append(v)
                    }
                },
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (executor.hasVision) {
                Icon(
                    imageVector = Icons.Default.Visibility,
                    contentDescription = "Vision capable",
                    tint = Color(0xFFA78BFA),
                    modifier = Modifier.size(12.dp),
                )
            }
        }
    }
}

@Composable
private fun RunProgressConduit(
    progress: Float,
    isLive: Boolean,
    isFailed: Boolean,
) {
    val inspection = LocalInspectionMode.current
    val sweepT = if (isLive && !inspection) {
        val transition = rememberInfiniteTransition(label = "conduit_sweep")
        val t by transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1750, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "conduit_sweep_t",
        )
        t
    } else {
        0.5f
    }

    val clamped = progress.coerceIn(0.04f, 1f)
    Canvas(
        modifier = Modifier
            .fillMaxWidth()
            .height(5.dp)
            .clip(RoundedCornerShape(4.dp)),
    ) {
        val corner = CornerRadius(4.dp.toPx(), 4.dp.toPx())
        drawRoundRect(
            color = AncillaPalette.Outline.copy(alpha = 0.55f),
            size = size,
            cornerRadius = corner,
        )
        val fillW = size.width * clamped
        val fillBrush = if (isFailed) {
            Brush.horizontalGradient(listOf(AncillaPalette.CoralRed, AncillaPalette.AmberWarning))
        } else {
            Brush.horizontalGradient(listOf(AncillaPalette.BioEmerald, AncillaPalette.LuminousCyan))
        }
        drawRoundRect(
            brush = fillBrush,
            size = Size(fillW, size.height),
            cornerRadius = corner,
        )
        if (isLive && fillW > 12.dp.toPx()) {
            val shimmerW = (fillW * 0.34f).coerceIn(14.dp.toPx(), 64.dp.toPx())
            val shimmerLeft = (sweepT * (fillW + shimmerW)) - shimmerW
            val clippedStart = shimmerLeft.coerceIn(0f, fillW)
            val clippedEnd = (shimmerLeft + shimmerW).coerceIn(0f, fillW)
            if (clippedEnd > clippedStart + 1f) {
                drawRoundRect(
                    brush = Brush.horizontalGradient(
                        colors = listOf(
                            Color.Transparent,
                            Color(0xFFF0FDFA).copy(alpha = 0.65f),
                            Color.Transparent,
                        ),
                        startX = clippedStart,
                        endX = clippedEnd,
                    ),
                    topLeft = Offset(clippedStart, 0f),
                    size = Size(clippedEnd - clippedStart, size.height),
                    cornerRadius = corner,
                )
            }
            // Luminous frontier spark
            drawCircle(
                color = AncillaPalette.LuminousCyan.copy(alpha = 0.55f),
                radius = 4.2.dp.toPx(),
                center = Offset(fillW, size.height / 2f),
            )
            drawCircle(
                color = Color(0xFFF0FDFA),
                radius = 2.4.dp.toPx(),
                center = Offset(fillW, size.height / 2f),
            )
        }
    }
}

@Composable
private fun RunKpiGrid(run: OrchestratorRunSummary) {
    val extended = LocalAncillaExtendedColors.current
    val conv = run.convergence
    val harbor = run.harborSummary
    val res = run.resilience
    val budget = run.budgetLedger

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            KpiCell(
                label = "Wave",
                value = "W${run.wave}/${run.maxWaves.coerceAtLeast(1)}",
                sub = humanPhase(run.phase),
                modifier = Modifier.weight(1f),
            )
            val convScorePct = conv?.scorePercent()
            KpiCell(
                label = "Convergence",
                value = convScorePct?.let { "$it%" } ?: "—",
                sub = conv?.let {
                    buildString {
                        append(it.status.replace('-', ' '))
                        if (it.unresolvedContradictions > 0) {
                            append(" · ${it.unresolvedContradictions} conflict")
                        }
                    }
                } ?: "Awaiting waves",
                valueColor = if ((convScorePct ?: 0) >= 75) AncillaPalette.BioEmerald else MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.weight(1f),
            )
        }

        if (harbor != null || res != null || budget != null) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val harborValue = RunMonitorFormatters.harborStatusLabel(run)
                val harborSub = harbor?.let {
                    val tests = if (it.passedTests != null && it.executedTests != null) {
                        "${it.passedTests}/${it.executedTests} tests"
                    } else {
                        it.stage
                    }
                    if (it.hostEscapeDetected) "HOST ESCAPE · $tests" else tests
                } ?: (run.txnBadgeLabel() ?: run.txnMode ?: "direct")

                KpiCell(
                    label = "Harbor E_strict",
                    value = harborValue,
                    sub = harborSub,
                    valueColor = when (RunMonitorFormatters.harborTone(harbor?.status, harbor?.hostEscapeDetected == true)) {
                        RunTone.POSITIVE -> AncillaPalette.BioEmerald
                        RunTone.NEGATIVE -> MaterialTheme.colorScheme.error
                        RunTone.WARNING -> extended.amberWarning
                        RunTone.NEUTRAL -> MaterialTheme.colorScheme.onSurface
                    },
                    modifier = Modifier.weight(1f),
                )

                val budgetOrResLabel = if (budget != null) "Budget" else "Resilience"
                val budgetOrResVal = if (budget != null) {
                    formatCompactTokens(budget.totalTokens)
                } else {
                    "E${res?.stateEpoch ?: 1}"
                }
                val budgetOrResSub = if (budget != null) {
                    val cost = String.format(Locale.US, "$%.3f", budget.estimatedCostUsd)
                    val resTag = res?.let { " · E${it.stateEpoch}" }.orEmpty()
                    if (budget.exceeded) "Exceeded · $cost" else "$cost$resTag"
                } else {
                    res?.let { "${it.activeRegime} · ${it.recoveryCount} rec" } ?: "nominal"
                }

                KpiCell(
                    label = budgetOrResLabel,
                    value = budgetOrResVal,
                    sub = budgetOrResSub,
                    valueColor = if (budget?.exceeded == true) extended.amberWarning else MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun KpiCell(
    label: String,
    value: String,
    sub: String,
    modifier: Modifier = Modifier,
    valueColor: Color = MaterialTheme.colorScheme.onSurface,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = value,
                style = AncillaTextStyles.numericMono,
                color = valueColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = sub,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WaveDetailCard(
    wave: OrchestratorWaveSummary,
    defaultCollapsed: Boolean = false,
) {
    var userExpanded by remember(wave.wave, wave.kind) { mutableStateOf<Boolean?>(null) }
    val isOpen = userExpanded ?: !defaultCollapsed
    val completedCount = wave.dispatches.count { it.status.equals("completed", ignoreCase = true) }
    val runningCount = wave.dispatches.count { it.status.equals("running", ignoreCase = true) }
    val failedCount = wave.dispatches.count {
        it.status.equals("failed", ignoreCase = true) || it.status.equals("timed_out", ignoreCase = true)
    }
    val summaryText = when {
        runningCount > 0 -> "$runningCount firing"
        failedCount > 0 -> "$failedCount failed"
        wave.dispatches.isNotEmpty() -> "$completedCount/${wave.dispatches.size} done"
        else -> "0 spec"
    }
    val summaryColor = when {
        runningCount > 0 -> AncillaPalette.LuminousCyan
        failedCount > 0 -> MaterialTheme.colorScheme.error
        else -> AncillaPalette.BioEmerald
    }

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier
            .fillMaxWidth()
            .animateContentSize(AncillaMotion.SpatialGentleSize),
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { userExpanded = !isOpen },
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.weight(1f).padding(end = 8.dp),
                ) {
                    Icon(
                        imageVector = if (isOpen) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                        contentDescription = if (isOpen) "Collapse wave" else "Expand wave",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "W${wave.wave} · ${wave.kind.replaceFirstChar { it.uppercaseChar() }}",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    text = summaryText,
                    style = AncillaTextStyles.numericMono,
                    color = summaryColor,
                    maxLines = 1,
                    softWrap = false,
                )
            }
            if (wave.goal.isNotBlank()) {
                Text(
                    text = wave.goal,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = if (isOpen) 2 else 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            AnimatedVisibility(
                visible = isOpen,
                enter = fadeIn() + expandVertically(),
                exit = fadeOut() + shrinkVertically(),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (d in wave.dispatches) {
                        DispatchRow(dispatch = d)
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DispatchRow(dispatch: OrchestratorDispatchSummary) {
    val modeColor = executionModeColor(dispatch.mode)
    val isFailed = dispatch.status.equals("failed", ignoreCase = true) ||
        dispatch.status.equals("timed_out", ignoreCase = true)
    val statusColor = when (dispatch.status.lowercase(Locale.US)) {
        "running" -> AncillaPalette.LuminousCyan
        "completed" -> AncillaPalette.BioEmerald
        "failed", "timed_out" -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        shape = MaterialTheme.shapes.extraSmall,
        border = BorderStroke(1.dp, if (isFailed) MaterialTheme.colorScheme.error.copy(alpha = 0.45f) else MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.weight(1f).padding(end = 6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(statusColor),
                    )
                    Text(
                        text = dispatch.displayLabel.ifBlank { dispatch.callsign },
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (dispatch.toolCalls > 0) {
                    Text(
                        text = "${dispatch.toolCalls} tools",
                        style = AncillaTextStyles.numericMono,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                RunMicroChip(
                    text = shortMode(dispatch.mode),
                    containerColor = modeColor.copy(alpha = 0.14f),
                    contentColor = modeColor,
                )
                if (dispatch.status.equals("timed_out", ignoreCase = true)) {
                    RunMicroChip(
                        text = "timed out",
                        containerColor = MaterialTheme.colorScheme.error.copy(alpha = 0.16f),
                        contentColor = MaterialTheme.colorScheme.error,
                    )
                }
                dispatch.verdict?.takeIf { it.isNotBlank() }?.let { verdict ->
                    val vColor = when (RunMonitorFormatters.verdictTone(verdict)) {
                        RunTone.POSITIVE -> AncillaPalette.BioEmerald
                        RunTone.NEGATIVE -> MaterialTheme.colorScheme.error
                        RunTone.WARNING -> AncillaPalette.AmberWarning
                        RunTone.NEUTRAL -> MaterialTheme.colorScheme.onSurfaceVariant
                    }
                    RunMicroChip(
                        text = verdict,
                        containerColor = vColor.copy(alpha = 0.16f),
                        contentColor = vColor,
                    )
                }
            }
            dispatch.activity?.takeIf { it.isNotBlank() }?.let { act ->
                Text(
                    text = act,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            dispatch.error?.takeIf { it.isNotBlank() }?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun StatusChip(
    label: String,
    dotColor: Color,
    containerColor: Color,
    contentColor: Color,
) {
    Surface(
        color = containerColor,
        shape = MaterialTheme.shapes.extraSmall,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(dotColor),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = contentColor,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Composable
private fun RunMicroChip(
    text: String,
    containerColor: Color,
    contentColor: Color,
) {
    Surface(
        color = containerColor,
        shape = MaterialTheme.shapes.extraSmall,
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            color = contentColor,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
        )
    }
}

internal enum class RunTone {
    POSITIVE,
    WARNING,
    NEGATIVE,
    NEUTRAL,
}

internal object RunMonitorFormatters {
    fun isNonCloudLocality(locality: String): Boolean {
        val norm = locality.trim().lowercase(Locale.US)
        return norm == "local" || norm == "tailnet" || norm == "tailscale"
    }

    fun verdictTone(verdict: String): RunTone = when (verdict.trim().lowercase(Locale.US)) {
        "verified", "approved" -> RunTone.POSITIVE
        "contradicted", "blocked", "failed" -> RunTone.NEGATIVE
        "issues-found", "partial" -> RunTone.WARNING
        else -> RunTone.WARNING
    }

    fun harborStatusLabel(run: OrchestratorRunSummary): String {
        val harbor = run.harborSummary
        return when (harbor?.status?.lowercase(Locale.US)) {
            "passed" -> if (harbor.hostEscapeDetected) "Escape" else "Passed"
            "failed" -> "Failed"
            "tampered" -> "Tampered"
            "error" -> "Error"
            "running" -> "Running"
            "skipped" -> "Skipped"
            else -> if (run.isIsolatedTxn) "Armed" else "—"
        }
    }

    fun harborTone(status: String?, hostEscapeDetected: Boolean): RunTone {
        if (hostEscapeDetected) return RunTone.NEGATIVE
        return when (status?.lowercase(Locale.US)) {
            "passed" -> RunTone.POSITIVE
            "failed", "tampered", "error" -> RunTone.NEGATIVE
            "running" -> RunTone.WARNING
            else -> RunTone.NEUTRAL
        }
    }

    fun computeRunProgress(run: OrchestratorRunSummary): Float {
        val st = run.status.lowercase(Locale.US)
        if (st == "completed" || run.phase.equals("done", ignoreCase = true)) return 1f
        val maxW = run.maxWaves.coerceAtLeast(1).toFloat()
        val base = (run.wave.coerceAtLeast(0).toFloat() / maxW).coerceIn(0f, 0.90f)
        val phaseFloor = when (run.phase.lowercase(Locale.US)) {
            "synthesizing" -> 0.92f
            "verifying", "refining", "repairing", "debating" -> maxOf(base, 0.72f)
            "executing" -> maxOf(base, 0.35f)
            "probing" -> maxOf(base, 0.24f)
            "initializing", "planning" -> 0.14f
            else -> maxOf(base, 0.25f)
        }
        return if (st == "partial" || st == "interrupted" || st == "cancelled") {
            phaseFloor.coerceIn(0.15f, 0.92f)
        } else {
            phaseFloor
        }
    }
}

private data class RunStatusVisual(
    val label: String,
    val accent: Color,
    val container: Color,
)

private fun runStatusStyle(status: String, amber: Color): RunStatusVisual = when (status.lowercase(Locale.US)) {
    "running" -> RunStatusVisual("LIVE", AncillaPalette.BioEmerald, AncillaPalette.BioEmerald.copy(alpha = 0.16f))
    "queued" -> RunStatusVisual("QUEUED", amber, amber.copy(alpha = 0.16f))
    "completed" -> RunStatusVisual("DONE", AncillaPalette.LuminousCyan, AncillaPalette.LuminousCyan.copy(alpha = 0.16f))
    "partial" -> RunStatusVisual("PARTIAL", amber, amber.copy(alpha = 0.16f))
    "interrupted" -> RunStatusVisual("PAUSED", amber, amber.copy(alpha = 0.16f))
    "failed" -> RunStatusVisual("FAILED", AncillaPalette.CoralRed, AncillaPalette.CoralRed.copy(alpha = 0.16f))
    "cancelled" -> RunStatusVisual("STOPPED", AncillaPalette.InkMuted, AncillaPalette.SurfaceHigh)
    else -> RunStatusVisual(status.uppercase(Locale.US), AncillaPalette.InkMuted, AncillaPalette.SurfaceHigh)
}

private fun executionModeColor(mode: String): Color = when (mode.lowercase(Locale.US)) {
    "workspace-write" -> AncillaPalette.LuminousCyan
    "read-only" -> AncillaPalette.BioEmerald
    "pure-inference" -> AncillaPalette.ElectricIndigo
    "visual" -> Color(0xFFA78BFA)
    else -> AncillaPalette.LuminousCyan
}

private fun shortMode(mode: String): String = when (mode.lowercase(Locale.US)) {
    "workspace-write" -> "write"
    "read-only" -> "verify"
    "pure-inference" -> "infer"
    "visual" -> "vision"
    else -> mode
}

private fun humanPhase(phase: String): String =
    phase.replace('-', ' ').replace('_', ' ').replaceFirstChar { it.uppercaseChar() }

private fun computeRunProgress(run: OrchestratorRunSummary): Float =
    RunMonitorFormatters.computeRunProgress(run)

private fun formatCompactTokens(tokens: Long): String = when {
    tokens >= 1_000_000L -> String.format(Locale.US, "%.1fM tok", tokens / 1_000_000.0)
    tokens >= 1_000L -> String.format(Locale.US, "%.1fk tok", tokens / 1_000.0)
    else -> "$tokens tok"
}

private fun cubicPoint(p0: Offset, p1: Offset, p2: Offset, p3: Offset, t: Float): Offset {
    val u = 1f - t
    val tt = t * t
    val uu = u * u
    val uuu = uu * u
    val ttt = tt * t
    val x = uuu * p0.x + 3f * uu * t * p1.x + 3f * u * tt * p2.x + ttt * p3.x
    val y = uuu * p0.y + 3f * uu * t * p1.y + 3f * u * tt * p2.y + ttt * p3.y
    return Offset(x, y)
}

@Preview(showBackground = true, backgroundColor = 0xFF04060A, widthDp = 360, heightDp = 820)
@Composable
private fun RunsScreenPreview() {
    AncillaTheme {
        RunsScreen(
            state = PreviewFixtures.runsActiveState,
            onRefreshRuns = {},
        )
    }
}
