package com.ancilla.companion.ui.runs

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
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
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.RemoveCircleOutline
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.ui.components.RollingDigits
import com.ancilla.companion.ui.components.ancillaSunkenSurface
import com.ancilla.companion.ui.components.rememberAncillaReducedMotion
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.LocalAncillaColors
import java.time.Instant
import java.util.Locale
import kotlin.math.roundToInt
import kotlinx.coroutines.delay

internal data class ConduitSegments(
    val doneFraction: Float,
    val activeFraction: Float,
    val waitingFraction: Float,
    val failedFraction: Float,
    val skippedFraction: Float,
    val completedRatioPct: Int,
    val doneCount: Int,
    val totalCount: Int,
)

internal fun computeConduitSegments(run: OrchestratorRunSummary): ConduitSegments {
    val dispatches = run.waves.flatMap { it.dispatches }
    if (dispatches.isNotEmpty()) {
        val total = dispatches.size
        var done = 0
        var active = 0
        var waiting = 0
        var failed = 0
        var skipped = 0
        for (d in dispatches) {
            when (d.status.lowercase(Locale.US)) {
                "completed" -> done++
                "running" -> if (run.isLive) active++ else skipped++
                "queued" -> waiting++
                "failed", "timed_out" -> failed++
                else -> skipped++
            }
        }
        val settled = done + failed + skipped
        val pct = ((settled.toFloat() / total.toFloat()) * 100f).roundToInt().coerceIn(0, 100)
        return ConduitSegments(
            doneFraction = done.toFloat() / total.toFloat(),
            activeFraction = active.toFloat() / total.toFloat(),
            waitingFraction = waiting.toFloat() / total.toFloat(),
            failedFraction = failed.toFloat() / total.toFloat(),
            skippedFraction = skipped.toFloat() / total.toFloat(),
            completedRatioPct = pct,
            doneCount = done,
            totalCount = total,
        )
    }

    val progress = RunMonitorFormatters.computeRunProgress(run).coerceIn(0f, 1f)
    val isFailed = run.status.equals("failed", ignoreCase = true)
    val isCancelled = run.status.equals("cancelled", ignoreCase = true)
    val isQueued = run.status.equals("queued", ignoreCase = true)
    val maxW = run.maxWaves.coerceAtLeast(1)
    val doneW = if (run.status.equals("completed", ignoreCase = true)) maxW else run.wave.coerceIn(0, maxW)
    return ConduitSegments(
        doneFraction = if (isFailed || isCancelled || isQueued) 0f else if (run.isLive) (progress * 0.55f).coerceIn(0f, 1f) else progress,
        activeFraction = if (run.isLive && !isQueued) (progress * 0.45f).coerceIn(0.08f, 1f) else 0f,
        waitingFraction = if (isQueued) progress.coerceAtLeast(0.14f) else 0f,
        failedFraction = if (isFailed) progress.coerceAtLeast(0.18f) else 0f,
        skippedFraction = if (isCancelled) progress.coerceAtLeast(0.15f) else 0f,
        completedRatioPct = (progress * 100f).roundToInt().coerceIn(0, 100),
        doneCount = doneW,
        totalCount = maxW,
    )
}

@Composable
internal fun RunProgressConduit(
    run: OrchestratorRunSummary,
    colors: AncillaExtendedColors = LocalAncillaColors.current,
    modifier: Modifier = Modifier,
) {
    val segments = remember(run.waves, run.status, run.phase, run.wave, run.maxWaves) {
        computeConduitSegments(run)
    }
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    val isLive = run.isLive

    var sweepT by remember(run.runId) { mutableFloatStateOf(if (inspection && isLive) 0.45f else 0f) }
    LaunchedEffect(isLive, inspection, reducedMotion, run.runId) {
        if (!isLive || inspection || reducedMotion) {
            sweepT = if (inspection && isLive) 0.45f else 0f
            return@LaunchedEffect
        }
        var lastNs = 0L
        while (true) {
            withFrameNanos { frameNs ->
                if (lastNs != 0L) {
                    val dt = ((frameNs - lastNs) / 1_000_000_000f).coerceIn(0f, 0.06f)
                    sweepT = (sweepT + dt / 1.5f) % 1f
                }
                lastNs = frameNs
            }
        }
    }

    val trackBg = colors.bgSunken.copy(alpha = 0.88f).compositeOver(colors.bgRaised)

    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .weight(1f)
                .height(8.dp)
                .clip(RoundedCornerShape(50))
                .background(trackBg)
                .border(1.dp, colors.borderStrong, RoundedCornerShape(50))
                .semantics {
                    contentDescription = "Run progress ${segments.doneCount} of ${segments.totalCount}, ${segments.completedRatioPct}%"
                },
        ) {
            Canvas(modifier = Modifier.fillMaxWidth().height(8.dp)) {
                val w = size.width
                val h = size.height
                if (w <= 0f || h <= 0f) return@Canvas

                // Vertical 14dp micro-ticks along optical track
                val tickSpacing = 14.dp.toPx()
                val tickColor = colors.cyber.copy(alpha = 0.14f)
                var tx = tickSpacing
                while (tx < w) {
                    drawLine(
                        color = tickColor,
                        start = Offset(tx, 0f),
                        end = Offset(tx, h),
                        strokeWidth = 1.dp.toPx(),
                    )
                    tx += tickSpacing
                }

                var cursorX = 0f
                val doneW = (w * segments.doneFraction).coerceIn(0f, w)
                if (doneW > 0.5f) {
                    drawRect(
                        brush = Brush.horizontalGradient(
                            listOf(colors.brand, colors.ok),
                            startX = cursorX,
                            endX = cursorX + doneW,
                        ),
                        topLeft = Offset(cursorX, 0f),
                        size = Size(doneW, h),
                    )
                    cursorX += doneW
                }

                val activeW = (w * segments.activeFraction).coerceIn(0f, (w - cursorX).coerceAtLeast(0f))
                if (activeW > 0.5f) {
                    clipRect(left = cursorX, top = 0f, right = cursorX + activeW, bottom = h) {
                        drawRect(
                            brush = Brush.horizontalGradient(
                                listOf(colors.brand.copy(alpha = 0.75f), colors.cyber, colors.orbitCrest),
                                startX = cursorX,
                                endX = cursorX + activeW,
                            ),
                            topLeft = Offset(cursorX, 0f),
                            size = Size(activeW, h),
                        )
                        // -55deg diagonal active wave stripes
                        val stripePeriod = 9.dp.toPx()
                        val stripeWidth = 3.5.dp.toPx()
                        val phaseShift = sweepT * stripePeriod
                        rotate(degrees = -55f, pivot = Offset(cursorX + activeW * 0.5f, h * 0.5f)) {
                            var sx = cursorX - h * 3f - stripePeriod + phaseShift
                            val maxSx = cursorX + activeW + h * 3f
                            while (sx < maxSx) {
                                drawRect(
                                    color = colors.cyber.copy(alpha = 0.55f),
                                    topLeft = Offset(sx, -h * 4f),
                                    size = Size(stripeWidth, h * 9f),
                                )
                                sx += stripePeriod
                            }
                        }
                    }
                    cursorX += activeW
                }

                val waitW = (w * segments.waitingFraction).coerceIn(0f, (w - cursorX).coerceAtLeast(0f))
                if (waitW > 0.5f) {
                    drawRect(
                        color = colors.warn,
                        topLeft = Offset(cursorX, 0f),
                        size = Size(waitW, h),
                    )
                    cursorX += waitW
                }

                val failW = (w * segments.failedFraction).coerceIn(0f, (w - cursorX).coerceAtLeast(0f))
                if (failW > 0.5f) {
                    drawRect(
                        color = colors.danger,
                        topLeft = Offset(cursorX, 0f),
                        size = Size(failW, h),
                    )
                    cursorX += failW
                }

                val skipW = (w * segments.skippedFraction).coerceIn(0f, (w - cursorX).coerceAtLeast(0f))
                if (skipW > 0.5f) {
                    drawRect(
                        color = colors.fgSubtle,
                        topLeft = Offset(cursorX, 0f),
                        size = Size(skipW, h),
                    )
                }

                // Luminous 3dp photonCore frontier spark at done boundary
                val minSparkX = 1.5.dp.toPx()
                val maxSparkX = w - 2.dp.toPx()
                if (isLive && activeW > 0.5f && maxSparkX >= minSparkX && doneW < maxSparkX) {
                    val sparkX = doneW.coerceIn(minSparkX, maxSparkX)
                    drawRect(
                        color = colors.cyber.copy(alpha = 0.50f),
                        topLeft = Offset(sparkX - 2.dp.toPx(), 0f),
                        size = Size(5.dp.toPx(), h),
                    )
                    drawRoundRect(
                        color = colors.photonCore,
                        topLeft = Offset(sparkX - 1.5.dp.toPx(), 0f),
                        size = Size(3.dp.toPx(), h),
                        cornerRadius = CornerRadius(1.5.dp.toPx(), 1.5.dp.toPx()),
                    )
                }
            }
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            RollingDigits(
                value = "${segments.doneCount}/${segments.totalCount}",
                style = AncillaTextStyles.captionMono.copy(fontWeight = FontWeight.Medium),
                color = colors.fgMuted,
            )
            Text(
                text = "${segments.completedRatioPct}%",
                style = AncillaTextStyles.captionMono,
                color = colors.fgSubtle,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

internal data class RunKpiCellModel(
    val key: String,
    val label: String,
    val value: String,
    val sub: String,
    val tone: RunTone = RunTone.NEUTRAL,
)

internal fun parseIsoInstantMillis(iso: String?): Long? {
    val trimmed = iso?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return runCatching { Instant.parse(trimmed).toEpochMilli() }.getOrNull()
}

internal fun formatDurationShort(durationMs: Long): String {
    val safe = durationMs.coerceAtLeast(0L)
    if (safe < 1_000L) return "${safe}ms"
    val totalSec = safe / 1_000L
    val hours = totalSec / 3_600L
    val mins = (totalSec % 3_600L) / 60L
    val secs = totalSec % 60L
    return when {
        hours > 0L -> String.format(Locale.US, "%dh %02dm", hours, mins)
        mins > 0L -> "${mins}m ${secs}s"
        else -> "${secs}s"
    }
}

internal fun resolveRunElapsedMs(
    run: OrchestratorRunSummary,
    nowMs: Long = System.currentTimeMillis(),
): Long? {
    val startMs = parseIsoInstantMillis(run.startedAt) ?: parseIsoInstantMillis(run.createdAt) ?: return null
    val endMs = parseIsoInstantMillis(run.endedAt) ?: if (run.isLive) nowMs else return null
    return (endMs - startMs).coerceAtLeast(0L)
}

internal fun buildRunKpiCells(
    run: OrchestratorRunSummary,
    nowMs: Long = System.currentTimeMillis(),
): List<RunKpiCellModel> {
    val cells = ArrayList<RunKpiCellModel>(6)
    val conv = run.convergence
    val harbor = run.harborSummary
    val budget = run.budgetLedger
    val res = run.resilience

    // 1. Wave
    cells.add(
        RunKpiCellModel(
            key = "wave",
            label = "Wave",
            value = "W${run.wave}/${run.maxWaves.coerceAtLeast(1)}",
            sub = humanPhase(run.phase),
            tone = if (run.isLive) RunTone.NEUTRAL else RunTone.NEUTRAL,
        ),
    )

    // 2. Agents
    val totalExecs = run.executors.size
    val allDispatches = run.waves.flatMap { it.dispatches }
    val activeCallsigns = allDispatches.mapNotNull {
        it.callsign.trim().lowercase(Locale.US).takeIf { c -> c.isNotEmpty() }
    }.toSet()
    val participated = if (totalExecs > 0) {
        run.executors.count { ex ->
            val cs = ex.callsign.trim().lowercase(Locale.US)
            cs.isNotEmpty() && activeCallsigns.contains(cs)
        }
    } else {
        activeCallsigns.size
    }
    val standby = (totalExecs - participated).coerceAtLeast(0)
    val agentsVal = when {
        totalExecs == 0 -> "0"
        allDispatches.isEmpty() -> "$totalExecs"
        else -> "$participated/$totalExecs"
    }
    val agentsSub = when {
        totalExecs == 0 -> "no roster"
        allDispatches.isEmpty() -> "armed"
        standby > 0 -> "$standby standby"
        else -> "${allDispatches.size} dispatches"
    }
    cells.add(
        RunKpiCellModel(
            key = "agents",
            label = "Agents",
            value = agentsVal,
            sub = agentsSub,
        ),
    )

    // 3. Convergence
    val convPct = conv?.scorePercent()
    val convTone = when {
        conv == null -> RunTone.NEUTRAL
        conv.status.equals("diverging", ignoreCase = true) -> RunTone.NEGATIVE
        conv.status.equals("refining", ignoreCase = true) || conv.unresolvedContradictions > 0 -> RunTone.WARNING
        conv.status.equals("converged", ignoreCase = true) || (convPct ?: 0) >= 75 -> RunTone.POSITIVE
        else -> RunTone.NEUTRAL
    }
    val convSub = conv?.let {
        buildString {
            append(it.status.replace('-', ' '))
            if (it.unresolvedContradictions > 0) {
                append(" · ${it.unresolvedContradictions} conflict")
            }
        }
    } ?: "Awaiting waves"
    cells.add(
        RunKpiCellModel(
            key = "convergence",
            label = "Convergence",
            value = convPct?.let { "$it%" } ?: "—",
            sub = convSub,
            tone = convTone,
        ),
    )

    // 4. Harbor
    val harborVal = RunMonitorFormatters.harborStatusLabel(run)
    val harborTone = RunMonitorFormatters.harborTone(
        status = harbor?.status,
        hostEscapeDetected = harbor?.hostEscapeDetected == true || harbor?.tamperedPaths?.isNotEmpty() == true,
    )
    val harborSub = harbor?.let {
        val base = if (it.passedTests != null && it.executedTests != null) {
            val baseStr = it.baselineTests?.let { b -> " (base $b)" }.orEmpty()
            "${it.passedTests}/${it.executedTests} tests$baseStr"
        } else if (it.durationMs > 0L) {
            "${it.stage} · ${formatDurationShort(it.durationMs)}"
        } else {
            it.stage
        }
        when {
            it.hostEscapeDetected -> "ESCAPE · $base"
            it.tamperedPaths.isNotEmpty() -> "TAMPERED (${it.tamperedPaths.size}) · $base"
            else -> base
        }
    } ?: (run.txnBadgeLabel() ?: run.txnMode ?: "direct")
    cells.add(
        RunKpiCellModel(
            key = "harbor",
            label = if (harbor != null) "Harbor ${harbor.stage}" else "Harbor",
            value = harborVal,
            sub = harborSub,
            tone = harborTone,
        ),
    )

    // 5. Budget
    val budgetVal = budget?.let { formatCompactTokens(it.totalTokens) } ?: "—"
    val budgetSub = budget?.let {
        val cost = String.format(Locale.US, "$%.3f", it.estimatedCostUsd)
        when {
            it.exceeded -> "Exceeded · $cost"
            it.maxCostUsd != null -> "$cost / $${String.format(Locale.US, "%.2f", it.maxCostUsd)}"
            it.maxTotalTokens != null -> "$cost · max ${formatCompactTokens(it.maxTotalTokens)}"
            else -> cost
        }
    } ?: "No ledger"
    cells.add(
        RunKpiCellModel(
            key = "budget",
            label = "Budget",
            value = budgetVal,
            sub = budgetSub,
            tone = if (budget?.exceeded == true) RunTone.WARNING else RunTone.NEUTRAL,
        ),
    )

    // 6. Elapsed or Resilience (produces 6 cells when populated, else 5 balanced cells)
    val elapsedMs = resolveRunElapsedMs(run, nowMs)
    if (elapsedMs != null) {
        val elapsedSub = when {
            res != null -> "Epoch E${res.stateEpoch} · ${res.activeRegime}"
            run.isLive -> "live elapsed"
            else -> run.strategy
        }
        cells.add(
            RunKpiCellModel(
                key = "elapsed",
                label = "Elapsed",
                value = formatDurationShort(elapsedMs),
                sub = elapsedSub,
                tone = if (res != null && !res.validUnderLatestState) RunTone.WARNING else RunTone.NEUTRAL,
            ),
        )
    } else if (res != null) {
        cells.add(
            RunKpiCellModel(
                key = "resilience",
                label = "Resilience",
                value = "E${res.stateEpoch}",
                sub = "${res.activeRegime} · ${res.recoveryCount} rec",
                tone = if (res.validUnderLatestState) RunTone.POSITIVE else RunTone.WARNING,
            ),
        )
    }

    return cells
}

/**
 * Balanced grid partition with zero empty grid voids:
 * - `fontScale >= 1.75f`: 1-col stacked rows
 * - `fontScale >= 1.5f || widthDp < 340f`: 2-up rows (last odd item spans full row)
 * - `340f <= widthDp < 700f`: 5 cells -> `3 + 2`; 6 cells -> `3 + 3`; 3 cells -> `3`
 * - `widthDp >= 700f`: single full row
 */
internal fun computeKpiRowPartition(
    cellCount: Int,
    widthDp: Float,
    fontScale: Float,
): List<List<Int>> {
    if (cellCount <= 0) return emptyList()
    val indices = (0 until cellCount).toList()
    return when {
        fontScale >= 1.75f -> indices.map { listOf(it) }
        fontScale >= 1.5f || widthDp < 340f -> indices.chunked(2)
        widthDp >= 700f -> listOf(indices)
        cellCount == 5 -> listOf(listOf(0, 1, 2), listOf(3, 4))
        cellCount == 6 -> listOf(listOf(0, 1, 2), listOf(3, 4, 5))
        else -> indices.chunked(3)
    }
}

@Composable
internal fun RunKpiStrip(
    run: OrchestratorRunSummary,
    colors: AncillaExtendedColors = LocalAncillaColors.current,
    modifier: Modifier = Modifier,
) {
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    var nowMs by remember(run.runId, run.startedAt, run.endedAt) {
        mutableLongStateOf(System.currentTimeMillis())
    }
    LaunchedEffect(run.runId, run.isLive, inspection, reducedMotion) {
        if (run.isLive && !inspection && !reducedMotion) {
            while (true) {
                delay(1_000L)
                nowMs = System.currentTimeMillis()
            }
        }
    }

    val cells = remember(run, nowMs) { buildRunKpiCells(run, nowMs) }
    val density = LocalDensity.current

    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.border)
            .border(1.dp, colors.borderStrong.copy(alpha = 0.7f), RoundedCornerShape(12.dp)),
    ) {
        val rows = remember(cells.size, maxWidth, density.fontScale) {
            computeKpiRowPartition(
                cellCount = cells.size,
                widthDp = maxWidth.value,
                fontScale = density.fontScale,
            )
        }
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            for (rowIndices in rows) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(IntrinsicSize.Max),
                    horizontalArrangement = Arrangement.spacedBy(1.dp),
                ) {
                    for (idx in rowIndices) {
                        val cell = cells[idx]
                        val valueColor = when (cell.tone) {
                            RunTone.POSITIVE -> colors.okText
                            RunTone.WARNING -> colors.warnText
                            RunTone.NEGATIVE -> colors.dangerText
                            RunTone.NEUTRAL -> if (cell.value == "—") colors.fgSubtle else colors.fg
                        }
                        KpiStripCell(
                            cell = cell,
                            valueColor = valueColor,
                            colors = colors,
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxHeight(),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun KpiStripCell(
    cell: RunKpiCellModel,
    valueColor: Color,
    colors: AncillaExtendedColors,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .background(colors.bgSunken.copy(alpha = 0.72f).compositeOver(colors.bgRaised))
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = cell.label,
            style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.5.sp),
            color = colors.fgSubtle,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        RollingDigits(
            value = cell.value,
            style = AncillaTextStyles.numericMono.copy(
                fontSize = 14.5.sp,
                lineHeight = 20.sp,
                fontWeight = FontWeight.SemiBold,
            ),
            color = valueColor,
        )
        Text(
            text = cell.sub,
            style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.5.sp),
            color = colors.fgSubtle,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

internal enum class PhaseCapsuleState {
    PLANNED,
    LIVE,
    DONE,
    FAILED,
}

internal data class PhaseRailItem(
    val waveIndex: Int,
    val label: String,
    val countSummary: String,
    val state: PhaseCapsuleState,
    val doneFraction: Float,
    val activeFraction: Float,
    val failedFraction: Float,
    val hasFailed: Boolean,
)

internal fun buildPhaseRailItems(run: OrchestratorRunSummary): List<PhaseRailItem> {
    val items = ArrayList<PhaseRailItem>()
    val existingWaves = run.waves.sortedBy { it.wave }
    for (w in existingWaves) {
        val total = w.dispatches.size
        val done = w.dispatches.count { it.status.equals("completed", ignoreCase = true) }
        val active = if (run.isLive) {
            w.dispatches.count { it.status.equals("running", ignoreCase = true) }
        } else {
            0
        }
        val failed = w.dispatches.count {
            it.status.equals("failed", ignoreCase = true) || it.status.equals("timed_out", ignoreCase = true)
        }
        val queued = w.dispatches.count { it.status.equals("queued", ignoreCase = true) }
        val allPlanned = total > 0 && queued == total
        val state = when {
            run.isLive && (active > 0 || (w.wave == run.wave && done < total)) -> PhaseCapsuleState.LIVE
            failed > 0 -> PhaseCapsuleState.FAILED
            allPlanned -> PhaseCapsuleState.PLANNED
            else -> PhaseCapsuleState.DONE
        }
        val countSummary = when {
            total == 0 -> "0 spec"
            allPlanned -> "$queued planned"
            failed > 0 -> "$done/$total · $failed err"
            else -> "$done/$total"
        }
        val denom = total.coerceAtLeast(1).toFloat()
        items.add(
            PhaseRailItem(
                waveIndex = w.wave,
                label = "W${w.wave} · ${w.kind.replaceFirstChar { it.uppercaseChar() }}",
                countSummary = countSummary,
                state = state,
                doneFraction = if (total == 0 && state == PhaseCapsuleState.DONE) 1f else done.toFloat() / denom,
                activeFraction = active.toFloat() / denom,
                failedFraction = failed.toFloat() / denom,
                hasFailed = failed > 0,
            ),
        )
    }

    val targetTotal = if (run.isLive) {
        maxOf(existingWaves.size, run.maxWaves.coerceAtMost(8))
    } else {
        existingWaves.size
    }
    val highestExisting = existingWaves.maxOfOrNull { it.wave } ?: 0
    if (run.isLive && items.size < targetTotal) {
        var nextWave = highestExisting + 1
        while (items.size < targetTotal) {
            items.add(
                PhaseRailItem(
                    waveIndex = nextWave,
                    label = "W$nextWave · Planned",
                    countSummary = "planned",
                    state = PhaseCapsuleState.PLANNED,
                    doneFraction = 0f,
                    activeFraction = 0f,
                    failedFraction = 0f,
                    hasFailed = false,
                ),
            )
            nextWave++
        }
    }
    return items
}

@Composable
internal fun PhaseRail(
    items: List<PhaseRailItem>,
    selectedWave: Int?,
    onSelectWave: (Int) -> Unit,
    colors: AncillaExtendedColors = LocalAncillaColors.current,
    modifier: Modifier = Modifier,
) {
    if (items.isEmpty()) return
    val density = LocalDensity.current
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()

    val hasLiveCapsule = items.any { it.state == PhaseCapsuleState.LIVE }
    var surgeT by remember { mutableFloatStateOf(if (inspection) 0.5f else 0f) }
    LaunchedEffect(hasLiveCapsule, inspection, reducedMotion) {
        if (!hasLiveCapsule || inspection || reducedMotion) {
            surgeT = if (inspection) 0.5f else 0f
            return@LaunchedEffect
        }
        var lastNs = 0L
        var raw = 0f
        while (true) {
            withFrameNanos { frameNs ->
                if (lastNs != 0L) {
                    val dt = ((frameNs - lastNs) / 1_000_000_000f).coerceIn(0f, 0.06f)
                    raw = (raw + dt / 2.2f) % 1f
                    surgeT = AncillaMotion.EaseInOut.transform(raw)
                }
                lastNs = frameNs
            }
        }
    }

    BoxWithConstraints(modifier = modifier.fillMaxWidth()) {
        val useSingleRowBridges = items.size < 4 && maxWidth >= 340.dp && density.fontScale < 1.5f
        if (useSingleRowBridges) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items.forEachIndexed { idx, item ->
                    PhaseRailCapsule(
                        item = item,
                        isSelected = selectedWave == item.waveIndex,
                        surgeT = surgeT,
                        reducedMotion = reducedMotion,
                        onClick = { onSelectWave(item.waveIndex) },
                        colors = colors,
                        modifier = Modifier.weight(1f),
                    )
                    if (idx < items.lastIndex) {
                        val nextItem = items[idx + 1]
                        PhaseRailBridge(
                            isLive = item.state != PhaseCapsuleState.PLANNED && nextItem.state == PhaseCapsuleState.LIVE,
                            isDone = item.state == PhaseCapsuleState.DONE && nextItem.state != PhaseCapsuleState.PLANNED,
                            surgeT = surgeT,
                            reducedMotion = reducedMotion,
                            colors = colors,
                        )
                    }
                }
            }
        } else {
            val cols = if (density.fontScale >= 1.75f || maxWidth < 276.dp) 1 else 2
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                items.chunked(cols).forEach { rowItems ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(IntrinsicSize.Max),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (item in rowItems) {
                            PhaseRailCapsule(
                                item = item,
                                isSelected = selectedWave == item.waveIndex,
                                surgeT = surgeT,
                                reducedMotion = reducedMotion,
                                onClick = { onSelectWave(item.waveIndex) },
                                colors = colors,
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxHeight(),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PhaseRailCapsule(
    item: PhaseRailItem,
    isSelected: Boolean,
    surgeT: Float,
    reducedMotion: Boolean,
    onClick: () -> Unit,
    colors: AncillaExtendedColors,
    modifier: Modifier = Modifier,
) {
    val borderColor = when {
        isSelected -> colors.cyberLine
        item.state == PhaseCapsuleState.LIVE -> colors.cyber.copy(alpha = 0.42f)
        item.hasFailed -> colors.danger.copy(alpha = 0.40f)
        item.state == PhaseCapsuleState.DONE -> colors.ok.copy(alpha = 0.28f)
        else -> colors.borderStrong
    }
    val containerBrush = when {
        item.state == PhaseCapsuleState.LIVE || isSelected -> Brush.linearGradient(
            listOf(
                colors.brandSoft.compositeOver(colors.bgRaised),
                colors.cyberSoft.compositeOver(colors.bgRaised),
            ),
        )
        item.hasFailed -> Brush.linearGradient(
            listOf(
                colors.dangerSoft.compositeOver(colors.bgRaised),
                colors.dangerSoft.compositeOver(colors.bgRaised),
            ),
        )
        else -> Brush.linearGradient(listOf(colors.bgRaised, colors.bgRaised))
    }

    Box(
        modifier = modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(AncillaRadii.phaseCapsule))
            .background(containerBrush)
            .border(1.dp, borderColor, RoundedCornerShape(AncillaRadii.phaseCapsule))
            .semantics {
                selected = isSelected
                contentDescription = "${item.label}, ${item.countSummary}"
            }
            .clickable(role = Role.Tab, onClick = onClick),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 10.dp, end = 10.dp, top = 7.dp, bottom = 7.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                PhaseCapsuleSymbol(state = item.state, colors = colors)
                Text(
                    text = item.label,
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RollingDigits(
                    value = item.countSummary,
                    style = AncillaTextStyles.captionMono.copy(fontSize = 10.5.sp),
                    color = if (item.hasFailed) colors.dangerText else colors.fgMuted,
                )
            }
            // 5.5dp optical rail strip
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(5.5.dp)
                    .clip(RoundedCornerShape(50))
                    .background(colors.bgSunken),
            ) {
                Canvas(modifier = Modifier.fillMaxWidth().height(5.5.dp)) {
                    val w = size.width
                    val h = size.height
                    if (w <= 0f || h <= 0f) return@Canvas
                    var cx = 0f
                    val doneW = (w * item.doneFraction).coerceIn(0f, w)
                    if (doneW > 0.5f) {
                        drawRect(
                            color = colors.ok,
                            topLeft = Offset(0f, 0f),
                            size = Size(doneW, h),
                        )
                        cx += doneW
                    }
                    val activeW = (w * item.activeFraction).coerceIn(0f, (w - cx).coerceAtLeast(0f))
                    if (activeW > 0.5f) {
                        drawRect(
                            brush = Brush.horizontalGradient(
                                listOf(colors.brand, colors.cyber, colors.orbitCrest),
                                startX = cx,
                                endX = cx + activeW,
                            ),
                            topLeft = Offset(cx, 0f),
                            size = Size(activeW, h),
                        )
                        if (!reducedMotion && activeW > 8.dp.toPx()) {
                            val surgeW = (activeW * 0.36f).coerceAtLeast(8.dp.toPx())
                            val surgeX = cx + (surgeT * (activeW - surgeW))
                            drawRect(
                                brush = Brush.horizontalGradient(
                                    listOf(Color.Transparent, colors.photonCore.copy(alpha = 0.72f), Color.Transparent),
                                    startX = surgeX,
                                    endX = surgeX + surgeW,
                                ),
                                topLeft = Offset(surgeX, 0f),
                                size = Size(surgeW, h),
                            )
                        }
                        cx += activeW
                    }
                    val failW = (w * item.failedFraction).coerceIn(0f, (w - cx).coerceAtLeast(0f))
                    if (failW > 0.5f) {
                        drawRect(
                            color = colors.danger,
                            topLeft = Offset(cx, 0f),
                            size = Size(failW, h),
                        )
                    }
                }
            }
        }
        if (isSelected) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth(0.64f)
                    .height(2.dp)
                    .background(
                        Brush.horizontalGradient(listOf(colors.brand, colors.cyber)),
                        RoundedCornerShape(50),
                    ),
            )
        }
    }
}

@Composable
private fun PhaseCapsuleSymbol(
    state: PhaseCapsuleState,
    colors: AncillaExtendedColors,
) {
    when (state) {
        PhaseCapsuleState.LIVE -> {
            // .crew-wave-beacon: 12dp square + 45deg rotated photonCore diamond
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(12.dp)
                    .clip(RoundedCornerShape(3.dp))
                    .background(colors.cyber.copy(alpha = 0.22f))
                    .border(1.dp, colors.cyber, RoundedCornerShape(3.dp)),
            ) {
                Canvas(modifier = Modifier.size(6.dp)) {
                    if (size.width <= 0f || size.height <= 0f) return@Canvas
                    val d = 4.dp.toPx()
                    rotate(degrees = 45f, pivot = center) {
                        drawRect(
                            color = colors.photonCore,
                            topLeft = Offset(center.x - d / 2f, center.y - d / 2f),
                            size = Size(d, d),
                        )
                    }
                }
            }
        }
        PhaseCapsuleState.DONE -> Icon(
            imageVector = Icons.Default.CheckCircle,
            contentDescription = null,
            tint = colors.okText,
            modifier = Modifier.size(13.dp),
        )
        PhaseCapsuleState.FAILED -> Icon(
            imageVector = Icons.Default.ErrorOutline,
            contentDescription = null,
            tint = colors.dangerText,
            modifier = Modifier.size(13.dp),
        )
        PhaseCapsuleState.PLANNED -> Icon(
            imageVector = Icons.Default.RemoveCircleOutline,
            contentDescription = null,
            tint = colors.fgSubtle,
            modifier = Modifier.size(13.dp),
        )
    }
}

@Composable
private fun PhaseRailBridge(
    isLive: Boolean,
    isDone: Boolean,
    surgeT: Float,
    reducedMotion: Boolean,
    colors: AncillaExtendedColors,
) {
    Canvas(
        modifier = Modifier
            .width(12.dp)
            .height(2.dp),
    ) {
        if (size.width <= 0f || size.height <= 0f) return@Canvas
        when {
            isLive -> {
                drawLine(
                    brush = Brush.horizontalGradient(
                        listOf(colors.brand, colors.cyber, colors.photonCore),
                    ),
                    start = Offset(0f, size.height / 2f),
                    end = Offset(size.width, size.height / 2f),
                    strokeWidth = 2.dp.toPx(),
                    cap = StrokeCap.Round,
                )
                if (!reducedMotion) {
                    val px = surgeT * size.width
                    drawCircle(
                        color = colors.photonCore,
                        radius = 1.8.dp.toPx(),
                        center = Offset(px, size.height / 2f),
                    )
                }
            }
            isDone -> drawLine(
                brush = Brush.horizontalGradient(listOf(colors.ok, colors.brand)),
                start = Offset(0f, size.height / 2f),
                end = Offset(size.width, size.height / 2f),
                strokeWidth = 2.dp.toPx(),
                cap = StrokeCap.Round,
            )
            else -> drawLine(
                color = colors.borderStrong,
                start = Offset(0f, size.height / 2f),
                end = Offset(size.width, size.height / 2f),
                strokeWidth = 1.5.dp.toPx(),
                cap = StrokeCap.Round,
            )
        }
    }
}

private fun safeTakePrefix(text: String, limit: Int): String {
    if (limit <= 0 || text.isEmpty()) return ""
    if (text.length <= limit) return text
    val cut = text.take(limit)
    return if (cut.isNotEmpty() && Character.isHighSurrogate(cut.last())) {
        cut.dropLast(1)
    } else {
        cut
    }
}

/**
 * Exact parity with `Timeline.tsx:117-140` `truncateGutterText`:
 * - `"Wave 1 · Dispatch"` -> `"W1 Dispatch"`
 * - `"Wave 10 · Dispatch"` -> `"W10 Disp"`
 * - `"Round 2 of 12"` -> `"R2 / 12"`
 */
internal fun truncateTimelineGutterLabel(
    rawName: String,
    maxChars: Int = 11,
): String {
    val trimmed = rawName.trim()
    if (maxChars <= 0) return ""
    if (maxChars == 1) return safeTakePrefix(trimmed, 1)
    if (trimmed.length <= maxChars) return trimmed

    val waveMatch = Regex("""^Wave\s+(\d+)\s*·\s*(.+)$""", RegexOption.IGNORE_CASE).find(trimmed)
    if (waveMatch != null) {
        val waveNum = waveMatch.groupValues[1]
        val kindWord = waveMatch.groupValues[2].trim()
        val compact = "W$waveNum $kindWord"
        if (compact.length <= maxChars) return compact
        val shortKind = when (kindWord.lowercase(Locale.US)) {
            "dispatch" -> "Disp"
            "execute" -> "Exec"
            else -> kindWord
        }
        val shorter = "W$waveNum $shortKind"
        if (shorter.length <= maxChars) return shorter
        return safeTakePrefix(compact, maxChars - 1).trimEnd() + "…"
    }

    val roundMatch = Regex("""^Round\s+(\d+)\s+of\s+(\d+)$""", RegexOption.IGNORE_CASE).find(trimmed)
    if (roundMatch != null) {
        val compact = "R${roundMatch.groupValues[1]} / ${roundMatch.groupValues[2]}"
        if (compact.length <= maxChars) return compact
    }

    return safeTakePrefix(trimmed, maxChars - 1).trimEnd() + "…"
}

internal data class TimelineLaneModel(
    val id: String,
    val label: String,
    val stateWord: String,
    val startFrac: Float,
    val endFrac: Float,
    val state: PhaseCapsuleState,
    val isQuietOrNoUpdate: Boolean,
)

internal fun buildTimelineLanes(run: OrchestratorRunSummary): List<TimelineLaneModel> {
    val waves = run.waves.sortedBy { it.wave }
    if (waves.isEmpty()) return emptyList()
    val totalSlots = if (run.isLive) {
        maxOf(waves.size, run.maxWaves.coerceAtMost(8))
    } else {
        waves.size
    }.coerceAtLeast(1)
    val lanes = ArrayList<TimelineLaneModel>(totalSlots)

    waves.forEachIndexed { idx, wave ->
        val sFrac = idx.toFloat() / totalSlots.toFloat()
        val eFrac = (idx + 1).toFloat() / totalSlots.toFloat()
        val hasRunning = run.isLive && wave.dispatches.any { it.status.equals("running", ignoreCase = true) }
        val hasFailed = wave.dispatches.any {
            it.status.equals("failed", ignoreCase = true) || it.status.equals("timed_out", ignoreCase = true)
        }
        val allQueued = wave.dispatches.isNotEmpty() && wave.dispatches.all { it.status.equals("queued", ignoreCase = true) }
        val laneState = when {
            run.isLive && (hasRunning || (idx == waves.lastIndex && !hasFailed)) -> PhaseCapsuleState.LIVE
            hasFailed -> PhaseCapsuleState.FAILED
            allQueued -> PhaseCapsuleState.PLANNED
            else -> PhaseCapsuleState.DONE
        }
        val kindTitle = wave.kind.replaceFirstChar { it.uppercaseChar() }
        val rawLabel = "Wave ${wave.wave} · $kindTitle"
        val doneCount = wave.dispatches.count { it.status.equals("completed", ignoreCase = true) }
        val word = when (laneState) {
            PhaseCapsuleState.LIVE -> "live"
            PhaseCapsuleState.FAILED -> "failed"
            PhaseCapsuleState.PLANNED -> "queued"
            PhaseCapsuleState.DONE -> "$doneCount/${wave.dispatches.size}"
        }
        lanes.add(
            TimelineLaneModel(
                id = "wave-${wave.wave}",
                label = truncateTimelineGutterLabel(rawLabel),
                stateWord = word,
                startFrac = sFrac,
                endFrac = eFrac,
                state = laneState,
                isQuietOrNoUpdate = allQueued,
            ),
        )
    }

    if (run.isLive && waves.size < totalSlots) {
        var nextWave = (waves.maxOfOrNull { it.wave } ?: 0) + 1
        for (idx in waves.size until totalSlots) {
            lanes.add(
                TimelineLaneModel(
                    id = "planned-$nextWave",
                    label = truncateTimelineGutterLabel("Wave $nextWave · Dispatch"),
                    stateWord = "planned",
                    startFrac = idx.toFloat() / totalSlots.toFloat(),
                    endFrac = (idx + 1).toFloat() / totalSlots.toFloat(),
                    state = PhaseCapsuleState.PLANNED,
                    isQuietOrNoUpdate = true,
                ),
            )
            nextWave++
        }
    }
    return lanes
}

@Composable
internal fun RunTimelinePanel(
    run: OrchestratorRunSummary,
    expanded: Boolean,
    onToggleExpanded: () -> Unit,
    colors: AncillaExtendedColors = LocalAncillaColors.current,
    modifier: Modifier = Modifier,
) {
    val lanes = remember(run.waves, run.maxWaves, run.isLive) { buildTimelineLanes(run) }
    if (lanes.isEmpty()) return
    val reducedMotion = rememberAncillaReducedMotion()
    val elapsedMs = resolveRunElapsedMs(run)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .ancillaSunkenSurface(
                cornerRadius = 12.dp,
                containerColor = colors.bgSunken.copy(alpha = 0.72f).compositeOver(colors.bgRaised),
                borderColor = colors.border,
                colors = colors,
            )
            .then(if (reducedMotion) Modifier else Modifier.animateContentSize(AncillaMotion.SpatialGentleSize)),
    ) {
        Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onToggleExpanded),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.weight(1f).padding(end = 8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Schedule,
                        contentDescription = null,
                        tint = colors.cyberText,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "Wave Sequence Timeline",
                        style = MaterialTheme.typography.labelLarge,
                        color = colors.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    elapsedMs?.let { ms ->
                        Text(
                            text = if (run.isLive) "now ${formatDurationShort(ms)}" else formatDurationShort(ms),
                            style = AncillaTextStyles.captionMono,
                            color = if (run.isLive) colors.cyberText else colors.fgMuted,
                            maxLines = 1,
                        )
                    }
                    Icon(
                        imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                        contentDescription = if (expanded) "Collapse timeline" else "Expand timeline",
                        tint = colors.fgMuted,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            AnimatedVisibility(
                visible = expanded,
                enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
                exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
            ) {
                BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                    val density = LocalDensity.current
                    val statusScale = density.fontScale.coerceIn(1f, 1.85f)
                    val gutterScale = density.fontScale.coerceIn(1f, 1.95f)
                    val statusWidth = (52f * statusScale).dp
                    val maxGutterForMinBar = (maxWidth - statusWidth - 16.dp - 64.dp).coerceAtLeast(74.dp)
                    val gutterWidth = (74f * gutterScale).dp.coerceAtMost(maxGutterForMinBar)

                    Column(
                        modifier = Modifier.padding(bottom = 6.dp),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        val activeEndFrac = lanes.lastOrNull {
                            it.state == PhaseCapsuleState.LIVE || it.state == PhaseCapsuleState.DONE || it.state == PhaseCapsuleState.FAILED
                        }?.endFrac ?: 1f

                        for (lane in lanes) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = lane.label,
                                    style = AncillaTextStyles.captionMono.copy(fontSize = 10.5.sp),
                                    color = colors.fgMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.width(gutterWidth),
                                )

                                Box(
                                    modifier = Modifier
                                        .weight(1f)
                                        .height(14.dp),
                                ) {
                                    Canvas(modifier = Modifier.fillMaxWidth().height(14.dp)) {
                                        val w = size.width
                                        val h = size.height
                                        if (w <= 0f || h <= 0f) return@Canvas
                                        val barTop = (h - 10.dp.toPx()) / 2f
                                        val barH = 10.dp.toPx()

                                        // Grid ticks
                                        for (q in 1..3) {
                                            val gx = w * (q / 4f)
                                            drawLine(
                                                color = colors.border.copy(alpha = 0.45f),
                                                start = Offset(gx, 0f),
                                                end = Offset(gx, h),
                                                strokeWidth = 1.dp.toPx(),
                                            )
                                        }

                                        val x0 = (w * lane.startFrac).coerceIn(0f, w)
                                        val maxSeg = (w - x0).coerceAtLeast(0f)
                                        val minBar = minOf(3.dp.toPx(), maxSeg)
                                        val x1 = (w * lane.endFrac).coerceIn(x0 + minBar, maxOf(x0 + minBar, w))
                                        val segW = (x1 - x0).coerceAtLeast(minBar)
                                        val cr = CornerRadius(3.dp.toPx(), 3.dp.toPx())

                                        if (segW > 0f) {
                                            when {
                                                lane.state == PhaseCapsuleState.FAILED -> {
                                                    drawRoundRect(
                                                        color = colors.dangerSoft.compositeOver(colors.bgRaised),
                                                        topLeft = Offset(x0, barTop),
                                                        size = Size(segW, barH),
                                                        cornerRadius = cr,
                                                    )
                                                    // 45deg danger hatch
                                                    clipRect(x0, barTop, x0 + segW, barTop + barH) {
                                                        val step = 5.dp.toPx()
                                                        var sx = x0 - barH
                                                        while (sx < x0 + segW + barH) {
                                                            drawLine(
                                                                color = colors.danger.copy(alpha = 0.72f),
                                                                start = Offset(sx, barTop + barH),
                                                                end = Offset(sx + barH, barTop),
                                                                strokeWidth = 1.8.dp.toPx(),
                                                            )
                                                            sx += step
                                                        }
                                                    }
                                                }
                                                lane.state == PhaseCapsuleState.PLANNED || lane.isQuietOrNoUpdate -> {
                                                    drawRoundRect(
                                                        color = colors.bgRaised,
                                                        topLeft = Offset(x0, barTop),
                                                        size = Size(segW, barH),
                                                        cornerRadius = cr,
                                                    )
                                                    // 135deg cyber hatch
                                                    clipRect(x0, barTop, x0 + segW, barTop + barH) {
                                                        val step = 5.dp.toPx()
                                                        var sx = x0 - barH
                                                        while (sx < x0 + segW + barH) {
                                                            drawLine(
                                                                color = colors.hatch,
                                                                start = Offset(sx, barTop),
                                                                end = Offset(sx + barH, barTop + barH),
                                                                strokeWidth = 1.6.dp.toPx(),
                                                            )
                                                            sx += step
                                                        }
                                                    }
                                                }
                                                lane.state == PhaseCapsuleState.LIVE -> {
                                                    drawRoundRect(
                                                        brush = Brush.horizontalGradient(
                                                            listOf(colors.brand, colors.cyber),
                                                            startX = x0,
                                                            endX = x0 + segW,
                                                        ),
                                                        topLeft = Offset(x0, barTop),
                                                        size = Size(segW, barH),
                                                        cornerRadius = cr,
                                                    )
                                                }
                                                else -> {
                                                    drawRoundRect(
                                                        color = colors.laneDone,
                                                        topLeft = Offset(x0, barTop),
                                                        size = Size(segW, barH),
                                                        cornerRadius = cr,
                                                    )
                                                }
                                            }
                                        }

                                        // Live end-line marker
                                        val endMin = 2.dp.toPx()
                                        val endMax = w - 1.dp.toPx()
                                        if (run.isLive && endMax >= endMin) {
                                            val endX = (w * activeEndFrac).coerceIn(endMin, endMax)
                                            drawLine(
                                                color = colors.cyber,
                                                start = Offset(endX, 0f),
                                                end = Offset(endX, h),
                                                strokeWidth = 1.5.dp.toPx(),
                                            )
                                        }
                                    }
                                }

                                Text(
                                    text = lane.stateWord,
                                    style = AncillaTextStyles.microLabel.copy(fontSize = 9.5.sp),
                                    color = when (lane.state) {
                                        PhaseCapsuleState.LIVE -> colors.cyberText
                                        PhaseCapsuleState.FAILED -> colors.dangerText
                                        PhaseCapsuleState.DONE -> colors.okText
                                        PhaseCapsuleState.PLANNED -> colors.fgSubtle
                                    },
                                    textAlign = TextAlign.End,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.width(statusWidth),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
