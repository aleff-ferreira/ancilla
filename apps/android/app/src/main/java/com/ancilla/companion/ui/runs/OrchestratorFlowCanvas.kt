package com.ancilla.companion.ui.runs

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.ui.components.ancillaSunkenSurface
import com.ancilla.companion.ui.components.rememberAncillaReducedMotion
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.LocalAncillaColors
import java.util.Locale
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.roundToInt

internal data class FlowPoint(
    val x: Float,
    val y: Float,
)

internal enum class FlowEdgeState {
    LIVE,
    VERIFY,
    DONE,
    FAILED,
    STALE,
    QUEUED,
    AMBIENT,
    IDLE,
}

internal enum class FlowEdgeKind {
    LEAD,
    DATA,
    VERIFY,
    DEBATE,
    REPAIR,
    HEDGE,
    CANARY,
    RESTART,
    SYNTH,
}

internal data class FlowFaultLineArc(
    val key: String,
    val start: FlowPoint,
    val end: FlowPoint,
    val topic: String,
    val isFalsified: Boolean,
)

internal data class FlowNodeLayout(
    val dispatch: OrchestratorDispatchSummary,
    val waveNumber: Int,
    val waveIdx: Int,
    val centerX: Float,
    val centerY: Float,
    val width: Float,
    val height: Float,
)

internal data class FlowStandbyNodeLayout(
    val executor: OrchestratorExecutorSummary,
    val centerX: Float,
    val centerY: Float,
    val width: Float,
    val height: Float,
)

internal data class FlowEdgeLayout(
    val key: String,
    val start: FlowPoint,
    val c1: FlowPoint,
    val c2: FlowPoint,
    val end: FlowPoint,
    val via: FlowPoint?,
    val state: FlowEdgeState,
    val mode: String,
    val delayFraction: Float,
    val sourceDispatchId: String?,
    val targetDispatchId: String?,
    val edgeKind: FlowEdgeKind = FlowEdgeKind.DATA,
    val waveKind: String = "dispatch",
    val abortedStale: Boolean = false,
) {
    val isLive: Boolean get() = state == FlowEdgeState.LIVE
    val isVerify: Boolean get() = state == FlowEdgeState.VERIFY
    val isFailed: Boolean get() = state == FlowEdgeState.FAILED
    val isStale: Boolean get() = state == FlowEdgeState.STALE
    val isDone: Boolean get() = state == FlowEdgeState.DONE
}

internal data class FlowWaveHeader(
    val centerX: Float,
    val title: String,
)

internal data class LiveFlowLayout(
    val canvasWidth: Float,
    val canvasHeight: Float,
    val leadCenter: FlowPoint,
    val leadWidth: Float,
    val leadHeight: Float,
    val synthCenter: FlowPoint,
    val synthWidth: Float,
    val synthHeight: Float,
    val waveHeaders: List<FlowWaveHeader>,
    val hiddenPriorWaves: Int,
    val hasWaves: Boolean,
    val dense: Boolean,
    val standbyExecutors: List<OrchestratorExecutorSummary>,
    val priorWaveOnlyExecutors: List<OrchestratorExecutorSummary> = emptyList(),
    val nodes: List<FlowNodeLayout>,
    val standbyNodes: List<FlowStandbyNodeLayout>,
    val edges: List<FlowEdgeLayout>,
    val faultLineArcs: List<FlowFaultLineArc> = emptyList(),
)

internal fun clipFlowLabel(raw: String, maxChars: Int): String {
    val trimmed = raw.trim()
    if (maxChars <= 0) return ""
    if (maxChars == 1) {
        val first = trimmed.take(1)
        return if (first.isNotEmpty() && Character.isHighSurrogate(first[0])) "" else first
    }
    if (trimmed.length <= maxChars) return trimmed
    var prefix = trimmed.take(maxChars - 1)
    if (prefix.isNotEmpty() && Character.isHighSurrogate(prefix.last())) {
        prefix = prefix.dropLast(1)
    }
    return prefix.trimEnd() + "…"
}

internal fun evalHorizontalCubic(
    sx: Float,
    sy: Float,
    cx: Float,
    ex: Float,
    ey: Float,
    t: Float,
): FlowPoint {
    val u = 1f - t
    val tt = t * t
    val uu = u * u
    val uuu = uu * u
    val ttt = tt * t
    val x = uuu * sx + 3f * uu * t * cx + 3f * u * tt * cx + ttt * ex
    val y = uuu * sy + 3f * uu * t * sy + 3f * u * tt * ey + ttt * ey
    return FlowPoint(x, y)
}

internal fun placeNonCollidingVia(
    sx: Float,
    sy: Float,
    cx: Float,
    ex: Float,
    ey: Float,
    wantsVia: Boolean,
    placedVias: MutableList<FlowPoint>,
    minSeparation: Float = 11f,
): FlowPoint? {
    if (!wantsVia) return null
    val candidates = floatArrayOf(0.5f, 0.34f, 0.66f, 0.25f, 0.75f)
    for (t in candidates) {
        val pt = evalHorizontalCubic(sx, sy, cx, ex, ey, t)
        val collides = placedVias.any { p -> hypot(p.x - pt.x, p.y - pt.y) < minSeparation }
        if (!collides) {
            placedVias.add(pt)
            return pt
        }
    }
    return null
}

internal fun computeLiveFlowLayout(
    run: OrchestratorRunSummary,
    widthPx: Float,
    minHeightPx: Float = 156f,
    rowPitchPx: Float = 48f,
    denseRowPitchPx: Float = 42f,
    topPadPx: Float = 32f,
    botPadPx: Float = 18f,
    viaMinSeparationPx: Float = 11f,
    densityScale: Float = 1f,
    fontScale: Float = 1f,
): LiveFlowLayout {
    // Show up to the latest 3 non-empty dispatch waves, rendering ALL dispatches in roster order
    // (never capped at 4, and never letting an empty planning/synthesis wave sever conduits).
    val dispatchWaves: List<OrchestratorWaveSummary> = run.waves
        .filter { it.dispatches.isNotEmpty() }
        .map { w -> w.copy(dispatches = RunMonitorFormatters.orderDispatchesByRoster(w.dispatches, run.executors)) }
    val shownWaves: List<OrchestratorWaveSummary> = dispatchWaves.takeLast(3)
    val hiddenPriorWaves = (dispatchWaves.size - shownWaves.size).coerceAtLeast(0)
    val hasWaves = shownWaves.isNotEmpty()
    val maxNodesInWave = if (hasWaves) {
        shownWaves.maxOf { max(1, it.dispatches.size) }.coerceAtLeast(1)
    } else {
        run.executors.size.coerceAtLeast(1)
    }
    val dense = maxNodesInWave >= 6
    val pitch = if (dense) denseRowPitchPx else rowPitchPx

    val s = densityScale.coerceAtLeast(0.75f)
    val fs = fontScale.coerceIn(1f, 1.65f)
    val baseWidth = widthPx.coerceAtLeast(300f * s * fs)
    val canvasHeight = max(minHeightPx, topPadPx + botPadPx + maxNodesInWave * pitch)
    val midY = topPadPx + (canvasHeight - topPadPx - botPadPx) / 2f

    val waveCols = if (hasWaves) shownWaves.size else 1
    val leadW = (baseWidth * 0.145f).coerceIn(88f * s * fs, 122f * s * fs)
    val synthW = leadW
    val coreH = (pitch * 0.90f).coerceAtLeast(38f * s)
    val marginX = (baseWidth * 0.022f).coerceIn(6f * s, 16f * s)

    val edgeGap = when {
        waveCols >= 3 -> (baseWidth * 0.040f).coerceIn(18f * s, 36f * s)
        waveCols == 2 -> (baseWidth * 0.055f).coerceIn(22f * s, 48f * s)
        else -> (baseWidth * 0.070f).coerceIn(22f * s, 60f * s)
    }

    val minNodeW = 96f * s * fs
    val minRequiredWidth = 2f * marginX + leadW + synthW + waveCols * minNodeW + (waveCols + 1) * edgeGap
    val safeWidth = max(baseWidth, minRequiredWidth)
    val leadX = marginX + leadW / 2f
    val synthX = safeWidth - marginX - synthW / 2f

    val availableSpan = (synthX - synthW / 2f) - (leadX + leadW / 2f)
    val nodeW = ((availableSpan - (waveCols + 1) * edgeGap) / waveCols.toFloat())
        .coerceIn(minNodeW, (if (waveCols >= 3) 148f else if (waveCols == 2) 174f else 210f) * s * fs)
    val nodeH = (pitch * 0.88f).coerceAtLeast(36f * s)

    val stageLeft = leadX + leadW / 2f + edgeGap + nodeW / 2f
    val stageRight = synthX - synthW / 2f - edgeGap - nodeW / 2f
    fun colX(idx: Int): Float {
        if (waveCols <= 1) return (stageLeft + stageRight) / 2f
        val step = (stageRight - stageLeft) / (waveCols - 1).toFloat()
        return stageLeft + idx * step
    }

    val waveHeaders = if (hasWaves) {
        shownWaves.mapIndexed { wIdx, w ->
            FlowWaveHeader(
                centerX = colX(wIdx),
                title = "W${w.wave} · ${w.kind.uppercase(Locale.US)}",
            )
        }
    } else {
        listOf(FlowWaveHeader(centerX = colX(0), title = "SPECIALISTS"))
    }

    val placedByWave = ArrayList<List<FlowNodeLayout>>(shownWaves.size)
    val standbyNodes = ArrayList<FlowStandbyNodeLayout>()
    val edges = ArrayList<FlowEdgeLayout>()
    val faultLineArcs = ArrayList<FlowFaultLineArc>()
    val placedVias = ArrayList<FlowPoint>()

    val isRunLive = run.isLive
    val synthActive = isRunLive && run.phase.equals("synthesizing", ignoreCase = true)
    val synthDone = !run.synthesisPreview.isNullOrBlank() || run.status.equals("completed", ignoreCase = true)

    if (hasWaves) {
        shownWaves.forEachIndexed { wIdx, wave ->
            val x = colX(wIdx)
            val dispatches = wave.dispatches
            val n = dispatches.size
            val totalH = max(0f, (n - 1) * pitch)
            val startY = midY - totalH / 2f
            val colItems = dispatches.mapIndexed { dIdx, d ->
                FlowNodeLayout(
                    dispatch = d,
                    waveNumber = wave.wave,
                    waveIdx = wIdx,
                    centerX = x,
                    centerY = startY + dIdx * pitch,
                    width = nodeW,
                    height = nodeH,
                )
            }
            placedByWave.add(colItems)
        }

        // Index real artifactId -> placed FlowNodeLayout for truthful dependency & verification routing
        val artifactToNode = HashMap<String, FlowNodeLayout>()
        for (col in placedByWave) {
            for (node in col) {
                val artId = node.dispatch.artifactId?.trim()
                if (!artId.isNullOrEmpty()) {
                    artifactToNode[artId] = node
                }
            }
        }

        // 1. Lead -> Wave 0
        val firstCol = placedByWave.firstOrNull().orEmpty()
        val firstWaveKind = shownWaves.firstOrNull()?.kind ?: "dispatch"
        firstCol.forEachIndexed { idx, item ->
            val sx = leadX + leadW / 2f
            val ex = item.centerX - nodeW / 2f
            val cx = (sx + ex) / 2f
            val edgeState = edgeStateForDispatchStatus(
                status = item.dispatch.status,
                isRunLive = isRunLive,
                isVerify = false,
                abortedStale = item.dispatch.abortedStale,
            )
            val via = placeNonCollidingVia(
                sx = sx,
                sy = midY,
                cx = cx,
                ex = ex,
                ey = item.centerY,
                wantsVia = edgeState == FlowEdgeState.LIVE,
                placedVias = placedVias,
                minSeparation = viaMinSeparationPx,
            )
            edges.add(
                FlowEdgeLayout(
                    key = "lead-${item.dispatch.dispatchId}",
                    start = FlowPoint(sx, midY),
                    c1 = FlowPoint(cx, midY),
                    c2 = FlowPoint(cx, item.centerY),
                    end = FlowPoint(ex, item.centerY),
                    via = via,
                    state = edgeState,
                    mode = item.dispatch.mode,
                    delayFraction = (idx * 0.18f) % 1f,
                    sourceDispatchId = null,
                    targetDispatchId = item.dispatch.dispatchId,
                    edgeKind = FlowEdgeKind.LEAD,
                    waveKind = firstWaveKind,
                    abortedStale = item.dispatch.abortedStale,
                ),
            )
        }

        // 2. Real Artifact Edges ONLY (dependsOnArtifacts -> DATA/waveKind, verifyArtifactId -> VERIFY).
        // Zero synthetic fallback edges when artifact references are absent.
        for (wIdx in shownWaves.indices) {
            val waveKind = shownWaves[wIdx].kind
            val curCol = placedByWave[wIdx]
            curCol.forEachIndexed { idx, target ->
                val d = target.dispatch
                // 2a. Data / Wave-kind handoffs from real dependsOnArtifacts (strictly forward: src.waveIdx < wIdx)
                d.dependsOnArtifacts.forEachIndexed { depIdx, depArtifactId ->
                    val src = artifactToNode[depArtifactId.trim()] ?: return@forEachIndexed
                    if (src.waveIdx >= wIdx || src.dispatch.dispatchId == d.dispatchId) return@forEachIndexed
                    val sx = src.centerX + nodeW / 2f
                    val ex = target.centerX - nodeW / 2f
                    val cx = (sx + ex) / 2f
                    val isStale = d.abortedStale || src.dispatch.abortedStale
                    val edgeState = edgeStateForDispatchStatus(
                        status = d.status,
                        isRunLive = isRunLive,
                        isVerify = waveKind.equals("verify", ignoreCase = true),
                        abortedStale = isStale,
                    )
                    val via = placeNonCollidingVia(
                        sx = sx,
                        sy = src.centerY,
                        cx = cx,
                        ex = ex,
                        ey = target.centerY,
                        wantsVia = !isStale && (edgeState == FlowEdgeState.LIVE || edgeState == FlowEdgeState.VERIFY),
                        placedVias = placedVias,
                        minSeparation = viaMinSeparationPx,
                    )
                    edges.add(
                        FlowEdgeLayout(
                            key = "dep-${src.dispatch.dispatchId}-${d.dispatchId}-$depIdx-$wIdx",
                            start = FlowPoint(sx, src.centerY),
                            c1 = FlowPoint(cx, src.centerY),
                            c2 = FlowPoint(cx, target.centerY),
                            end = FlowPoint(ex, target.centerY),
                            via = via,
                            state = edgeState,
                            mode = d.mode,
                            delayFraction = ((idx + depIdx) * 0.16f) % 1f,
                            sourceDispatchId = src.dispatch.dispatchId,
                            targetDispatchId = d.dispatchId,
                            edgeKind = edgeKindForWaveKind(waveKind),
                            waveKind = waveKind,
                            abortedStale = isStale,
                        ),
                    )
                }

                // 2b. Verification cross-beam from real verifyArtifactId (strictly forward: src.waveIdx < wIdx)
                val verifyId = d.verifyArtifactId?.trim()
                if (!verifyId.isNullOrEmpty()) {
                    val src = artifactToNode[verifyId]
                    if (src != null && src.waveIdx < wIdx && src.dispatch.dispatchId != d.dispatchId) {
                        val sx = src.centerX + nodeW / 2f
                        val ex = target.centerX - nodeW / 2f
                        val cx = (sx + ex) / 2f
                        val isStale = d.abortedStale || src.dispatch.abortedStale
                        val edgeState = edgeStateForDispatchStatus(
                            status = d.status,
                            isRunLive = isRunLive,
                            isVerify = true,
                            abortedStale = isStale,
                        )
                        val via = placeNonCollidingVia(
                            sx = sx,
                            sy = src.centerY,
                            cx = cx,
                            ex = ex,
                            ey = target.centerY,
                            wantsVia = !isStale && edgeState != FlowEdgeState.FAILED,
                            placedVias = placedVias,
                            minSeparation = viaMinSeparationPx,
                        )
                        edges.add(
                            FlowEdgeLayout(
                                key = "verify-${src.dispatch.dispatchId}-${d.dispatchId}-$wIdx",
                                start = FlowPoint(sx, src.centerY),
                                c1 = FlowPoint(cx, src.centerY),
                                c2 = FlowPoint(cx, target.centerY),
                                end = FlowPoint(ex, target.centerY),
                                via = via,
                                state = edgeState,
                                mode = d.mode,
                                delayFraction = (idx * 0.19f) % 1f,
                                sourceDispatchId = src.dispatch.dispatchId,
                                targetDispatchId = d.dispatchId,
                                edgeKind = FlowEdgeKind.VERIFY,
                                waveKind = waveKind,
                                abortedStale = isStale,
                            ),
                        )
                    }
                }
            }
        }

        // 3. Last Wave -> Synthesis
        val lastCol = placedByWave.lastOrNull().orEmpty()
        val lastWaveKind = shownWaves.lastOrNull()?.kind ?: "dispatch"
        lastCol.forEachIndexed { idx, item ->
            val sx = item.centerX + nodeW / 2f
            val ex = synthX - synthW / 2f
            val cx = (sx + ex) / 2f
            // Only completed non-stale specialists converge into Synthesis.
            val st = item.dispatch.status.lowercase(Locale.US)
            val isStale = item.dispatch.abortedStale
            val edgeState = when {
                isStale -> FlowEdgeState.STALE
                st == "failed" || st == "timed_out" -> FlowEdgeState.FAILED
                synthDone && st == "completed" -> FlowEdgeState.DONE
                st == "completed" && (synthActive || isRunLive) -> FlowEdgeState.LIVE
                else -> FlowEdgeState.IDLE
            }
            val via = placeNonCollidingVia(
                sx = sx,
                sy = item.centerY,
                cx = cx,
                ex = ex,
                ey = midY,
                wantsVia = !isStale && edgeState == FlowEdgeState.LIVE,
                placedVias = placedVias,
                minSeparation = viaMinSeparationPx,
            )
            edges.add(
                FlowEdgeLayout(
                    key = "synth-${item.dispatch.dispatchId}",
                    start = FlowPoint(sx, item.centerY),
                    c1 = FlowPoint(cx, item.centerY),
                    c2 = FlowPoint(cx, midY),
                    end = FlowPoint(ex, midY),
                    via = via,
                    state = edgeState,
                    mode = item.dispatch.mode,
                    delayFraction = (idx * 0.21f) % 1f,
                    sourceDispatchId = item.dispatch.dispatchId,
                    targetDispatchId = null,
                    edgeKind = FlowEdgeKind.SYNTH,
                    waveKind = lastWaveKind,
                    abortedStale = isStale,
                ),
            )
        }

        // 4. Claim-pool Fault Lines & Contested/Falsified Hypothesis Tension Arcs
        val openFaultLines = run.claimPool?.faultLines
            ?.filter { !it.status.equals("resolved", ignoreCase = true) }
            .orEmpty()
        openFaultLines.forEachIndexed { fIdx, fl ->
            val nodes = fl.opposingArtifactIds.mapNotNull { artifactToNode[it.trim()] }.distinctBy { it.dispatch.dispatchId }
            if (nodes.size >= 2) {
                val nA = nodes[0]
                val nB = nodes[1]
                faultLineArcs.add(
                    FlowFaultLineArc(
                        key = "fl-${fl.faultLineId.ifBlank { fIdx.toString() }}",
                        start = FlowPoint(nA.centerX, nA.centerY),
                        end = FlowPoint(nB.centerX, nB.centerY),
                        topic = fl.topic,
                        isFalsified = fl.severity.equals("high", ignoreCase = true),
                    ),
                )
            }
        }
        run.hypotheses.forEachIndexed { hIdx, hyp ->
            val st = hyp.status.lowercase(Locale.US)
            if (st == "contested" || st == "falsified") {
                val sup = hyp.supportingArtifacts.firstNotNullOfOrNull { artifactToNode[it.trim()] }
                val chal = hyp.challengingArtifacts.firstNotNullOfOrNull { artifactToNode[it.trim()] }
                if (sup != null && chal != null && sup.dispatch.dispatchId != chal.dispatch.dispatchId) {
                    faultLineArcs.add(
                        FlowFaultLineArc(
                            key = "hyp-${hyp.id.ifBlank { hIdx.toString() }}",
                            start = FlowPoint(sup.centerX, sup.centerY),
                            end = FlowPoint(chal.centerX, chal.centerY),
                            topic = hyp.statement,
                            isFalsified = st == "falsified",
                        ),
                    )
                }
            }
        }
    } else {
        // Planning / Standby stage: Lead -> ALL selected executors -> Synthesis
        val centerX = colX(0)
        val n = run.executors.size.coerceAtLeast(1)
        val totalH = max(0f, (n - 1) * pitch)
        val startY = midY - totalH / 2f
        run.executors.forEachIndexed { idx, exec ->
            val y = startY + idx * pitch
            standbyNodes.add(
                FlowStandbyNodeLayout(
                    executor = exec,
                    centerX = centerX,
                    centerY = y,
                    width = nodeW,
                    height = nodeH,
                ),
            )
            val sx = leadX + leadW / 2f
            val ex = centerX - nodeW / 2f
            val cx = (sx + ex) / 2f
            val edgeState = if (isRunLive) FlowEdgeState.LIVE else FlowEdgeState.IDLE
            val via = placeNonCollidingVia(
                sx = sx,
                sy = midY,
                cx = cx,
                ex = ex,
                ey = y,
                wantsVia = edgeState == FlowEdgeState.LIVE,
                placedVias = placedVias,
                minSeparation = viaMinSeparationPx,
            )
            edges.add(
                FlowEdgeLayout(
                    key = "plan-${exec.agentKey.ifBlank { exec.callsign }}-$idx",
                    start = FlowPoint(sx, midY),
                    c1 = FlowPoint(cx, midY),
                    c2 = FlowPoint(cx, y),
                    end = FlowPoint(ex, y),
                    via = via,
                    state = edgeState,
                    mode = exec.mode,
                    delayFraction = (idx * 0.18f) % 1f,
                    sourceDispatchId = null,
                    targetDispatchId = null,
                ),
            )
            val sx2 = centerX + nodeW / 2f
            val ex2 = synthX - synthW / 2f
            val cx2 = (sx2 + ex2) / 2f
            edges.add(
                FlowEdgeLayout(
                    key = "plan-synth-${exec.agentKey.ifBlank { exec.callsign }}-$idx",
                    start = FlowPoint(sx2, y),
                    c1 = FlowPoint(cx2, y),
                    c2 = FlowPoint(cx2, midY),
                    end = FlowPoint(ex2, midY),
                    via = null,
                    state = FlowEdgeState.IDLE,
                    mode = exec.mode,
                    delayFraction = (idx * 0.18f) % 1f,
                    sourceDispatchId = null,
                    targetDispatchId = null,
                ),
            )
        }
    }

    val dispatchedCallsigns = HashSet<String>()
    for (w in run.waves) {
        for (d in w.dispatches) {
            val cs = d.callsign.trim().lowercase(Locale.US)
            if (cs.isNotEmpty()) dispatchedCallsigns.add(cs)
        }
    }
    val standbyExecutors = if (hasWaves) {
        run.executors.filter { exec ->
            val cs = exec.callsign.trim().lowercase(Locale.US)
            cs.isEmpty() || !dispatchedCallsigns.contains(cs)
        }
    } else {
        emptyList()
    }
    val shownCallsigns = HashSet<String>()
    for (w in shownWaves) {
        for (d in w.dispatches) {
            val cs = d.callsign.trim().lowercase(Locale.US)
            if (cs.isNotEmpty()) shownCallsigns.add(cs)
        }
    }
    val priorWaveOnlyExecutors = if (hasWaves && hiddenPriorWaves > 0) {
        run.executors.filter { exec ->
            val cs = exec.callsign.trim().lowercase(Locale.US)
            cs.isNotEmpty() && dispatchedCallsigns.contains(cs) && !shownCallsigns.contains(cs)
        }
    } else {
        emptyList()
    }

    return LiveFlowLayout(
        canvasWidth = safeWidth,
        canvasHeight = canvasHeight,
        leadCenter = FlowPoint(leadX, midY),
        leadWidth = leadW,
        leadHeight = coreH,
        synthCenter = FlowPoint(synthX, midY),
        synthWidth = synthW,
        synthHeight = coreH,
        waveHeaders = waveHeaders,
        hiddenPriorWaves = hiddenPriorWaves,
        hasWaves = hasWaves,
        dense = dense,
        standbyExecutors = standbyExecutors,
        priorWaveOnlyExecutors = priorWaveOnlyExecutors,
        nodes = placedByWave.flatten(),
        standbyNodes = standbyNodes,
        edges = edges,
        faultLineArcs = faultLineArcs,
    )
}

private fun edgeKindForWaveKind(waveKind: String): FlowEdgeKind = when (waveKind.trim().lowercase(Locale.US)) {
    "verify" -> FlowEdgeKind.VERIFY
    "debate" -> FlowEdgeKind.DEBATE
    "repair", "refine" -> FlowEdgeKind.REPAIR
    "hedge" -> FlowEdgeKind.HEDGE
    "canary" -> FlowEdgeKind.CANARY
    "restart" -> FlowEdgeKind.RESTART
    else -> FlowEdgeKind.DATA
}

private fun edgeStateForDispatchStatus(
    status: String,
    isRunLive: Boolean,
    isVerify: Boolean,
    abortedStale: Boolean = false,
): FlowEdgeState =
    if (abortedStale) {
        FlowEdgeState.STALE
    } else {
        when (status.lowercase(Locale.US)) {
            "running" -> when {
                !isRunLive -> FlowEdgeState.IDLE
                isVerify -> FlowEdgeState.VERIFY
                else -> FlowEdgeState.LIVE
            }
            "completed" -> if (isVerify && isRunLive) FlowEdgeState.VERIFY else FlowEdgeState.DONE
            "failed", "timed_out" -> FlowEdgeState.FAILED
            "queued" -> FlowEdgeState.QUEUED
            else -> FlowEdgeState.IDLE
        }
    }

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun OrchestratorLiveFlowPanel(
    run: OrchestratorRunSummary,
    selectedDispatchId: String?,
    onSelectDispatch: (String) -> Unit,
    colors: AncillaExtendedColors = LocalAncillaColors.current,
    modifier: Modifier = Modifier,
) {
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    val isLive = run.isLive
    val synthActive = isLive && run.phase.equals("synthesizing", ignoreCase = true)
    val synthDone = !run.synthesisPreview.isNullOrBlank() || run.status.equals("completed", ignoreCase = true)
    val coherence = run.synthesisCoherence
    val coherenceFragile = coherence != null &&
        (!coherence.passed || coherence.unresolvedFaultLinesCount > 0 || coherence.fragmentationRiskScore >= 0.45) &&
        !coherence.repaired
    val harborAlert = run.harborSummary?.let {
        it.hostEscapeDetected || it.tamperedPaths.isNotEmpty() || it.status.equals("tampered", ignoreCase = true)
    } == true

    // Track real positive telemetry increments (toolCalls, outputTokens, stateEpoch) for 600ms burst energy
    val prevTelemetry = remember(run.runId) { mutableStateMapOf<String, Long>() }
    val burstPeakMs = remember(run.runId) { mutableStateMapOf<String, Long>() }
    var burstUntilMs by remember(run.runId) { mutableLongStateOf(0L) }
    val telemetryKey = remember(run.waves, run.resilience?.stateEpoch, run.outputTokens) {
        var total = (run.resilience?.stateEpoch?.toLong() ?: 0L) + run.outputTokens
        for (w in run.waves) {
            for (d in w.dispatches) {
                total += d.toolCalls.toLong() + d.outputTokens
            }
        }
        total
    }
    LaunchedEffect(telemetryKey, run.runId) {
        val nowMs = System.currentTimeMillis()
        var newestBurst = 0L
        for (w in run.waves) {
            for (d in w.dispatches) {
                val metric = d.toolCalls.toLong() + d.outputTokens
                val prev = prevTelemetry[d.dispatchId]
                if (prev != null && metric > prev) {
                    burstPeakMs[d.dispatchId] = nowMs
                    newestBurst = nowMs
                }
                prevTelemetry[d.dispatchId] = metric
            }
        }
        val runMetric = (run.resilience?.stateEpoch?.toLong() ?: 0L) + run.outputTokens
        val prevRun = prevTelemetry["__run__"]
        if (prevRun != null && runMetric > prevRun) {
            burstPeakMs["__run__"] = nowMs
            newestBurst = nowMs
        }
        prevTelemetry["__run__"] = runMetric
        if (newestBurst > 0L) {
            burstUntilMs = newestBurst + 600L
        }
    }

    val hasLiveDispatches = remember(run.waves, isLive) {
        isLive && run.waves.any { w -> w.dispatches.any { d -> d.status.equals("running", ignoreCase = true) && !d.abortedStale } }
    }
    val burstActive = burstUntilMs > 0L
    val hasActiveClock = isLive && !inspection && !reducedMotion && (hasLiveDispatches || synthActive || run.waves.isEmpty() || burstActive)
    var pulseT by remember(run.runId) { mutableFloatStateOf(if (inspection && isLive) 0.44f else 0f) }
    var frameClockMs by remember(run.runId) { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(hasActiveClock, run.runId) {
        if (!hasActiveClock) {
            pulseT = if (inspection && isLive) 0.44f else 0f
            return@LaunchedEffect
        }
        var lastNs = 0L
        while (true) {
            withFrameNanos { frameNs ->
                if (lastNs != 0L) {
                    val dtSec = ((frameNs - lastNs) / 1_000_000_000f).coerceIn(0f, 0.06f)
                    pulseT = (pulseT + dtSec / 1.62f) % 1f
                    val now = System.currentTimeMillis()
                    frameClockMs = now
                    val deadline = burstUntilMs
                    if (deadline > 0L && now >= deadline) {
                        burstUntilMs = 0L
                    }
                }
                lastNs = frameNs
            }
        }
    }

    val participationBadge = remember(run.executors, run.waves) {
        RunMonitorFormatters.participationBadgeText(run)
    }
    val dispatchWaves = remember(run.waves) {
        run.waves.filter { it.dispatches.isNotEmpty() }
    }
    val hasWaves = dispatchWaves.isNotEmpty()
    val hiddenPriorWaves = (dispatchWaves.size - 3).coerceAtLeast(0)
    val dotColor = when {
        harborAlert -> colors.danger
        isLive -> colors.cyber
        synthDone -> colors.ok
        else -> colors.fgSubtle
    }
    val badgeVisual = when {
        !hasWaves -> Triple(colors.brandSoft.compositeOver(colors.bgRaised), colors.brandText, colors.brandLine)
        run.executors.size > 0 && participationBadge.contains("standby") ->
            Triple(colors.cyberSoft.compositeOver(colors.bgRaised), colors.cyberText, colors.cyberLine)
        else -> Triple(colors.okSoft.compositeOver(colors.bgRaised), colors.okText, colors.ok.copy(alpha = 0.35f))
    }

    val stageBg = colors.bgSunken.copy(alpha = 0.88f).compositeOver(colors.bgRaised)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .ancillaSunkenSurface(
                cornerRadius = 12.dp,
                containerColor = stageBg,
                borderColor = if (harborAlert) colors.danger.copy(alpha = 0.55f) else colors.border,
                colors = colors,
            )
            .padding(horizontal = 10.dp, vertical = 10.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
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
                            text = "INTELLIGENCE EMERGENCE FLOW",
                            style = AncillaTextStyles.microLabel,
                            color = colors.cyberText,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                    }

                    if (harborAlert) {
                        val hSummary = run.harborSummary
                        val tamperCount = hSummary.tamperedPaths.size
                        val shieldText = when {
                            hSummary.hostEscapeDetected -> "HOST ESCAPE"
                            tamperCount > 0 -> "TAMPERED ($tamperCount)"
                            else -> "TAMPER ALERT"
                        }
                        Surface(
                            color = colors.dangerSoft.compositeOver(colors.bgRaised),
                            shape = RoundedCornerShape(50),
                            border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.55f)),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Shield,
                                    contentDescription = null,
                                    tint = colors.dangerText,
                                    modifier = Modifier.size(11.dp),
                                )
                                Text(
                                    text = shieldText,
                                    style = AncillaTextStyles.microLabel.copy(fontSize = 9.sp),
                                    color = colors.dangerText,
                                    maxLines = 1,
                                )
                            }
                        }
                    }

                    if (run.executors.isNotEmpty()) {
                        Surface(
                            color = badgeVisual.first,
                            shape = RoundedCornerShape(50),
                            border = BorderStroke(1.dp, badgeVisual.third),
                        ) {
                            Text(
                                text = participationBadge,
                                style = AncillaTextStyles.microLabel.copy(fontSize = 9.5.sp),
                                color = badgeVisual.second,
                                maxLines = 1,
                                modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                            )
                        }
                    }
                }

                Text(
                    text = buildString {
                        if (hiddenPriorWaves > 0) {
                            append("+$hiddenPriorWaves prior wave${if (hiddenPriorWaves == 1) "" else "s"} · ")
                        }
                        append(
                            when {
                                hasWaves -> if (dispatchWaves.takeLast(3).size >= 2) {
                                    "Tap node to inspect · Swipe →"
                                } else {
                                    "Tap node to inspect"
                                }
                                isLive -> "Planning synaptic routing…"
                                else -> "Standby"
                            },
                        )
                    },
                    style = AncillaTextStyles.captionMono.copy(fontSize = 10.sp),
                    color = colors.fgSubtle,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (run.executors.isNotEmpty() || hasWaves) {
                BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                    val density = LocalDensity.current
                    val fontScale = density.fontScale.coerceIn(1f, 2.0f)
                    val textScale = density.fontScale.coerceIn(1f, 1.65f)
                    val shownWaveCount = dispatchWaves.takeLast(3).size.coerceAtLeast(1)
                    val minReadableDp = when {
                        shownWaveCount >= 3 -> (640f * textScale).dp
                        shownWaveCount == 2 -> (460f * textScale).dp
                        else -> maxWidth.coerceAtLeast((328f * textScale).dp)
                    }
                    val requestedStageWidthDp = if (maxWidth < minReadableDp) minReadableDp else maxWidth
                    val scrollState = rememberScrollState()

                    val layout = with(density) {
                        computeLiveFlowLayout(
                            run = run,
                            widthPx = requestedStageWidthDp.toPx(),
                            minHeightPx = (148.dp * fontScale).toPx(),
                            rowPitchPx = (48.dp * fontScale).toPx(),
                            denseRowPitchPx = (44.dp * fontScale).toPx(),
                            topPadPx = (28.dp * fontScale).toPx(),
                            botPadPx = (14.dp * fontScale).toPx(),
                            viaMinSeparationPx = 11.dp.toPx(),
                            densityScale = density.density,
                            fontScale = textScale,
                        )
                    }
                    val stageWidthDp = with(density) { layout.canvasWidth.toDp() }
                    val needsScroll = stageWidthDp > maxWidth
                    val stageHeightDp = with(density) { layout.canvasHeight.toDp() }
                    val tracePath = remember { Path() }
                    val dashIntervals = remember { floatArrayOf(14f, 22f) }
                    val queuedDashEffect = remember {
                        PathEffect.dashPathEffect(floatArrayOf(10f, 10f), phase = 0f)
                    }
                    val idleDashEffect = remember {
                        PathEffect.dashPathEffect(floatArrayOf(7f, 10f), phase = 0f)
                    }

                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .then(if (needsScroll) Modifier.horizontalScroll(scrollState) else Modifier),
                    ) {
                        Box(
                            modifier = Modifier
                                .width(stageWidthDp)
                                .height(stageHeightDp),
                        ) {
                            // 1. Substrate, radial auras, cubic Bezier conduits, vias, photons, and silicon pins
                            Canvas(modifier = Modifier.fillMaxSize()) {
                                if (size.width <= 0f || size.height <= 0f) return@Canvas
                                // Micro-dot matrix substrate (18dp grid)
                                val dotStep = 18.dp.toPx()
                                val dotColorMatrix = colors.cyber.copy(alpha = if (colors.isDark) 0.14f else 0.16f)
                                var gx = dotStep * 0.5f
                                while (gx < size.width) {
                                    var gy = dotStep * 0.5f
                                    while (gy < size.height) {
                                        drawCircle(
                                            color = dotColorMatrix,
                                            radius = 0.85.dp.toPx(),
                                            center = Offset(gx, gy),
                                        )
                                        gy += dotStep
                                    }
                                    gx += dotStep
                                }

                                // Lead ambient aura
                                drawCircle(
                                    brush = Brush.radialGradient(
                                        colors = listOf(
                                            colors.brand.copy(alpha = 0.24f),
                                            colors.cyber.copy(alpha = 0.08f),
                                            Color.Transparent,
                                        ),
                                        center = Offset(layout.leadCenter.x, layout.leadCenter.y),
                                        radius = layout.leadWidth * 0.72f,
                                    ),
                                    radius = layout.leadWidth * 0.72f,
                                    center = Offset(layout.leadCenter.x, layout.leadCenter.y),
                                )

                                // Synthesis ambient aura
                                if (synthActive || synthDone) {
                                    val auraBase = if (synthDone) colors.ok else colors.cyber
                                    drawCircle(
                                        brush = Brush.radialGradient(
                                            colors = listOf(
                                                auraBase.copy(alpha = 0.26f),
                                                colors.brand.copy(alpha = 0.08f),
                                                Color.Transparent,
                                            ),
                                            center = Offset(layout.synthCenter.x, layout.synthCenter.y),
                                            radius = layout.synthWidth * 0.72f,
                                        ),
                                        radius = layout.synthWidth * 0.72f,
                                        center = Offset(layout.synthCenter.x, layout.synthCenter.y),
                                    )
                                }

                                // Lead top & bottom micro-pins
                                val pinH = 3.5.dp.toPx()
                                val leadHalfH = layout.leadHeight / 2f
                                val pinOffsets = floatArrayOf(-14.dp.toPx(), 0f, 14.dp.toPx())
                                pinOffsets.forEachIndexed { pIdx, dx ->
                                    val pinColor = if (pIdx == 1) colors.cyber else colors.brand
                                    val px = layout.leadCenter.x + dx
                                    drawLine(
                                        color = pinColor.copy(alpha = 0.5f),
                                        start = Offset(px, layout.leadCenter.y - leadHalfH - pinH),
                                        end = Offset(px, layout.leadCenter.y - leadHalfH),
                                        strokeWidth = 1.2.dp.toPx(),
                                        cap = StrokeCap.Round,
                                    )
                                    drawLine(
                                        color = pinColor.copy(alpha = 0.5f),
                                        start = Offset(px, layout.leadCenter.y + leadHalfH),
                                        end = Offset(px, layout.leadCenter.y + leadHalfH + pinH),
                                        strokeWidth = 1.2.dp.toPx(),
                                        cap = StrokeCap.Round,
                                    )
                                }

                                // Synthesis top & bottom micro-pins
                                val synthPinBase = if (synthDone) colors.ok else colors.cyber
                                pinOffsets.forEachIndexed { pIdx, dx ->
                                    val pinColor = if (pIdx == 1 && !synthDone) colors.brand else synthPinBase
                                    val px = layout.synthCenter.x + dx
                                    drawLine(
                                        color = pinColor.copy(alpha = 0.45f),
                                        start = Offset(px, layout.synthCenter.y - leadHalfH - pinH),
                                        end = Offset(px, layout.synthCenter.y - leadHalfH),
                                        strokeWidth = 1.2.dp.toPx(),
                                        cap = StrokeCap.Round,
                                    )
                                    drawLine(
                                        color = pinColor.copy(alpha = 0.45f),
                                        start = Offset(px, layout.synthCenter.y + leadHalfH),
                                        end = Offset(px, layout.synthCenter.y + leadHalfH + pinH),
                                        strokeWidth = 1.2.dp.toPx(),
                                        cap = StrokeCap.Round,
                                    )
                                }

                                // Edges & switching vias
                                for (edge in layout.edges) {
                                    val highlighted = selectedDispatchId != null &&
                                        (edge.sourceDispatchId == selectedDispatchId || edge.targetDispatchId == selectedDispatchId)
                                    val isStale = edge.state == FlowEdgeState.STALE || edge.abortedStale
                                    val isEnergized = !isStale && (edge.isLive || (edge.isVerify && isLive))
                                    val isAmbient = edge.state == FlowEdgeState.AMBIENT
                                    val isQueued = edge.state == FlowEdgeState.QUEUED
                                    val isIdle = edge.state == FlowEdgeState.IDLE
                                    val modeAccent = resolveExecutionModeVisual(edge.mode, colors).indicator

                                    val strokeBrush = when (edge.state) {
                                        FlowEdgeState.STALE -> Brush.horizontalGradient(
                                            listOf(colors.warn, colors.fgSubtle),
                                            startX = edge.start.x,
                                            endX = edge.end.x,
                                        )
                                        FlowEdgeState.FAILED -> Brush.horizontalGradient(
                                            listOf(colors.danger, colors.danger),
                                            startX = edge.start.x,
                                            endX = edge.end.x,
                                        )
                                        FlowEdgeState.VERIFY -> Brush.horizontalGradient(
                                            listOf(colors.ion, colors.cyber, colors.ok),
                                            startX = edge.start.x,
                                            endX = edge.end.x,
                                        )
                                        FlowEdgeState.LIVE -> when (edge.edgeKind) {
                                            FlowEdgeKind.DEBATE -> Brush.horizontalGradient(
                                                listOf(colors.warn, colors.ion, colors.warn),
                                                startX = edge.start.x,
                                                endX = edge.end.x,
                                            )
                                            FlowEdgeKind.REPAIR -> Brush.horizontalGradient(
                                                listOf(colors.ok, colors.brand, colors.cyber),
                                                startX = edge.start.x,
                                                endX = edge.end.x,
                                            )
                                            FlowEdgeKind.HEDGE, FlowEdgeKind.CANARY -> Brush.horizontalGradient(
                                                listOf(colors.ion, colors.cyber),
                                                startX = edge.start.x,
                                                endX = edge.end.x,
                                            )
                                            FlowEdgeKind.RESTART -> Brush.horizontalGradient(
                                                listOf(colors.warn, colors.danger, colors.cyber),
                                                startX = edge.start.x,
                                                endX = edge.end.x,
                                            )
                                            else -> Brush.horizontalGradient(
                                                listOf(colors.brand, colors.cyber, colors.orbitCrest),
                                                startX = edge.start.x,
                                                endX = edge.end.x,
                                            )
                                        }
                                        FlowEdgeState.DONE, FlowEdgeState.AMBIENT -> Brush.horizontalGradient(
                                            listOf(colors.brand.copy(alpha = 0.85f), colors.ok),
                                            startX = edge.start.x,
                                            endX = edge.end.x,
                                        )
                                        FlowEdgeState.QUEUED -> Brush.horizontalGradient(
                                            listOf(modeAccent, modeAccent),
                                            startX = edge.start.x,
                                            endX = edge.end.x,
                                        )
                                        FlowEdgeState.IDLE -> Brush.horizontalGradient(
                                            listOf(colors.fgSubtle, colors.fgSubtle),
                                            startX = edge.start.x,
                                            endX = edge.end.x,
                                        )
                                    }

                                    val targetBurstPeak = edge.targetDispatchId?.let { burstPeakMs[it] }
                                        ?: edge.sourceDispatchId?.let { burstPeakMs[it] }
                                        ?: 0L
                                    val burstEnergy = if (!reducedMotion && targetBurstPeak > 0L) {
                                        val ageMs = (frameClockMs - targetBurstPeak).coerceAtLeast(0L)
                                        if (ageMs < 600L) (1f - ageMs / 600f).coerceIn(0f, 1f) else 0f
                                    } else {
                                        0f
                                    }

                                    tracePath.rewind()
                                    tracePath.moveTo(edge.start.x, edge.start.y)
                                    tracePath.cubicTo(
                                        edge.c1.x,
                                        edge.c1.y,
                                        edge.c2.x,
                                        edge.c2.y,
                                        edge.end.x,
                                        edge.end.y,
                                    )

                                    if (!isStale && (isEnergized || edge.isDone || edge.isVerify || highlighted || burstEnergy > 0.05f)) {
                                        drawPath(
                                            path = tracePath,
                                            brush = strokeBrush,
                                            alpha = (if (highlighted) 0.25f else if (isEnergized) 0.16f else 0.10f) + 0.18f * burstEnergy,
                                            style = Stroke(
                                                width = (if (highlighted) 5.5f else if (isEnergized) 4.4f else 2.8f).dp.toPx() + 2.dp.toPx() * burstEnergy,
                                                cap = StrokeCap.Round,
                                            ),
                                        )
                                    }

                                    val baseAlpha = when {
                                        highlighted -> 0.96f
                                        isStale -> 0.62f
                                        isQueued -> 0.56f
                                        isIdle -> 0.42f
                                        isAmbient -> 0.45f
                                        isEnergized -> 0.78f + 0.18f * burstEnergy
                                        else -> 0.68f
                                    }
                                    drawPath(
                                        path = tracePath,
                                        brush = strokeBrush,
                                        alpha = baseAlpha,
                                        style = Stroke(
                                            width = (if (highlighted) 1.85f else if (isEnergized) 1.45f else if (isQueued || isStale) 1.25f else 1.15f).dp.toPx(),
                                            cap = StrokeCap.Round,
                                            pathEffect = when {
                                                isStale || isQueued || edge.edgeKind == FlowEdgeKind.HEDGE || edge.edgeKind == FlowEdgeKind.CANARY -> queuedDashEffect
                                                isIdle || isAmbient || edge.edgeKind == FlowEdgeKind.DEBATE -> idleDashEffect
                                                else -> null
                                            },
                                        ),
                                    )

                                    if (isEnergized && !reducedMotion) {
                                        drawPath(
                                            path = tracePath,
                                            brush = strokeBrush,
                                            alpha = 0.72f + 0.22f * burstEnergy,
                                            style = Stroke(
                                                width = 1.7.dp.toPx(),
                                                cap = StrokeCap.Round,
                                                pathEffect = PathEffect.dashPathEffect(dashIntervals, phase = -pulseT * 36f),
                                            ),
                                        )
                                    }

                                    // Slashed stall marker on abortedStale edges or discontinuity tick on restart
                                    if (isStale || edge.edgeKind == FlowEdgeKind.RESTART) {
                                        val midPt = evalHorizontalCubic(
                                            sx = edge.start.x,
                                            sy = edge.start.y,
                                            cx = edge.c1.x,
                                            ex = edge.end.x,
                                            ey = edge.end.y,
                                            t = 0.5f,
                                        )
                                        val slashR = 3.6.dp.toPx()
                                        val slashColor = if (isStale) colors.warn else colors.danger
                                        drawLine(
                                            color = slashColor,
                                            start = Offset(midPt.x - slashR, midPt.y + slashR),
                                            end = Offset(midPt.x + slashR, midPt.y - slashR),
                                            strokeWidth = 1.5.dp.toPx(),
                                            cap = StrokeCap.Round,
                                        )
                                    }

                                    // Non-colliding diamond switching via
                                    edge.via?.let { via ->
                                        val viaSize = 4.6.dp.toPx()
                                        val viaStroke = when {
                                            edge.isVerify -> colors.ok
                                            edge.edgeKind == FlowEdgeKind.DEBATE -> colors.warn
                                            edge.edgeKind == FlowEdgeKind.REPAIR -> colors.brand
                                            else -> colors.cyber
                                        }
                                        rotate(degrees = 45f, pivot = Offset(via.x, via.y)) {
                                            drawRoundRect(
                                                color = colors.bgRaised,
                                                topLeft = Offset(via.x - viaSize / 2f, via.y - viaSize / 2f),
                                                size = Size(viaSize, viaSize),
                                                cornerRadius = androidx.compose.ui.geometry.CornerRadius(0.9.dp.toPx(), 0.9.dp.toPx()),
                                            )
                                            drawRoundRect(
                                                color = viaStroke,
                                                topLeft = Offset(via.x - viaSize / 2f, via.y - viaSize / 2f),
                                                size = Size(viaSize, viaSize),
                                                cornerRadius = androidx.compose.ui.geometry.CornerRadius(0.9.dp.toPx(), 0.9.dp.toPx()),
                                                style = Stroke(width = 1.dp.toPx()),
                                            )
                                        }
                                    }

                                    // Firing action-potential photons (guarded by reducedMotion & strictly suppressed on stale/failed edges)
                                    val showPhotons = !isStale && !reducedMotion && isLive && (isEnergized || edge.isDone || isAmbient)
                                    if (showPhotons) {
                                        val tPrimary = (pulseT + edge.delayFraction) % 1f
                                        val pPrimary = evalHorizontalCubic(
                                            sx = edge.start.x,
                                            sy = edge.start.y,
                                            cx = edge.c1.x,
                                            ex = edge.end.x,
                                            ey = edge.end.y,
                                            t = tPrimary,
                                        )
                                        if (isEnergized) {
                                            val haloR = (4.2f + 1.8f * burstEnergy).dp.toPx()
                                            val coreR = (2.2f + 0.8f * burstEnergy).dp.toPx()
                                            drawCircle(
                                                color = (if (edge.isVerify) colors.ion else colors.cyber).copy(alpha = 0.36f + 0.24f * burstEnergy),
                                                radius = haloR,
                                                center = Offset(pPrimary.x, pPrimary.y),
                                            )
                                            drawCircle(
                                                color = colors.photonCore,
                                                radius = coreR,
                                                center = Offset(pPrimary.x, pPrimary.y),
                                            )
                                            if (burstEnergy > 0.05f || edge.edgeKind == FlowEdgeKind.DEBATE) {
                                                val tEcho = (tPrimary + 0.78f) % 1f
                                                val pEcho = evalHorizontalCubic(
                                                    sx = edge.start.x,
                                                    sy = edge.start.y,
                                                    cx = edge.c1.x,
                                                    ex = edge.end.x,
                                                    ey = edge.end.y,
                                                    t = tEcho,
                                                )
                                                drawCircle(
                                                    color = when {
                                                        edge.edgeKind == FlowEdgeKind.DEBATE -> colors.warn
                                                        edge.isVerify -> colors.ok
                                                        else -> colors.cyberText
                                                    },
                                                    radius = 1.6.dp.toPx(),
                                                    center = Offset(pEcho.x, pEcho.y),
                                                )
                                            }
                                        } else {
                                            drawCircle(
                                                color = colors.ok.copy(alpha = 0.85f),
                                                radius = 1.7.dp.toPx(),
                                                center = Offset(pPrimary.x, pPrimary.y),
                                            )
                                        }
                                    }
                                }

                                // Fault-line & contested hypothesis tension arcs (only when real open faultLines / contested hypotheses exist)
                                for (arc in layout.faultLineArcs) {
                                    val arcColor = if (arc.isFalsified) colors.danger else colors.warn
                                    val midX = (arc.start.x + arc.end.x) * 0.5f + 16.dp.toPx()
                                    val midY = (arc.start.y + arc.end.y) * 0.5f
                                    tracePath.rewind()
                                    tracePath.moveTo(arc.start.x, arc.start.y)
                                    tracePath.quadraticTo(midX, midY, arc.end.x, arc.end.y)
                                    drawPath(
                                        path = tracePath,
                                        color = arcColor.copy(alpha = 0.78f),
                                        style = Stroke(
                                            width = 1.4.dp.toPx(),
                                            cap = StrokeCap.Round,
                                            pathEffect = idleDashEffect,
                                        ),
                                    )
                                    drawCircle(
                                        color = arcColor,
                                        radius = 2.4.dp.toPx(),
                                        center = Offset(midX * 0.5f + (arc.start.x + arc.end.x) * 0.25f, midY),
                                    )
                                }
                            }

                            // 2. Column Headers
                            layout.waveHeaders.forEach { header ->
                                val headerWidth = (112f * textScale).dp
                                val halfW = with(density) { (headerWidth / 2).toPx() }
                                Text(
                                    text = header.title,
                                    style = AncillaTextStyles.microLabel.copy(fontSize = 8.8.sp),
                                    color = colors.fgSubtle,
                                    textAlign = TextAlign.Center,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier
                                        .width(headerWidth)
                                        .offset {
                                            IntOffset((header.centerX - halfW).roundToInt(), 2.dp.roundToPx())
                                        },
                                )
                            }

                            // 3. Lead Core Node
                            val leadWidthDp = with(density) { layout.leadWidth.toDp() }
                            val leadHeightDp = with(density) { layout.leadHeight.toDp() }
                            Surface(
                                color = colors.bgRaised,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.45.dp, colors.brand),
                                modifier = Modifier
                                    .width(leadWidthDp)
                                    .height(leadHeightDp)
                                    .offset {
                                        IntOffset(
                                            (layout.leadCenter.x - layout.leadWidth / 2f).roundToInt(),
                                            (layout.leadCenter.y - layout.leadHeight / 2f).roundToInt(),
                                        )
                                    },
                            ) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .padding(horizontal = 8.dp, vertical = 4.dp),
                                    verticalArrangement = Arrangement.Center,
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(5.dp)
                                                .clip(CircleShape)
                                                .background(colors.brand),
                                        )
                                        Text(
                                            text = "LEAD CORE",
                                            style = AncillaTextStyles.microLabel.copy(fontSize = 8.5.sp),
                                            color = colors.brandText,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    Text(
                                        text = run.lead.displayLabel,
                                        style = AncillaTextStyles.captionMono.copy(
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        ),
                                        color = colors.fg,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }

                            // 4. Wave Dispatch Nodes (clickable >= 48.dp touch target)
                            layout.nodes.forEach { node ->
                                val dispatch = node.dispatch
                                val isSelected = selectedDispatchId == dispatch.dispatchId
                                val isRunning = isLive && dispatch.status.equals("running", ignoreCase = true)
                                val effectiveStatus = effectiveDispatchStatus(dispatch.status, isLive)
                                val isStale = dispatch.abortedStale
                                val isFailed = effectiveStatus.equals("failed", ignoreCase = true) ||
                                    effectiveStatus.equals("timed_out", ignoreCase = true)
                                val statusVisual = if (isStale) {
                                    colors.warn to colors.warnText
                                } else {
                                    resolveDispatchFlowStroke(effectiveStatus, dispatch.mode, colors)
                                }
                                val modeVisual = resolveExecutionModeVisual(dispatch.mode, colors)
                                val hitW = with(density) { max(node.width, 48.dp.toPx()) }
                                val hitH = with(density) { max(node.height, 48.dp.toPx()) }
                                val nodeWDp = with(density) { node.width.toDp() }
                                val nodeHDp = with(density) { node.height.toDp() }
                                val hitWDp = with(density) { hitW.toDp() }
                                val hitHDp = with(density) { hitH.toDp() }

                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier
                                        .width(hitWDp)
                                        .height(hitHDp)
                                        .offset {
                                            IntOffset(
                                                (node.centerX - hitW / 2f).roundToInt(),
                                                (node.centerY - hitH / 2f).roundToInt(),
                                            )
                                        }
                                        .clip(RoundedCornerShape(10.dp))
                                        .semantics {
                                            contentDescription = "Inspect ${dispatch.callsign} ($effectiveStatus)"
                                        }
                                        .clickable(role = Role.Button) {
                                            onSelectDispatch(dispatch.dispatchId)
                                        },
                                ) {
                                    val liveFill = if (isRunning) {
                                        Brush.linearGradient(
                                            listOf(
                                                colors.brand.copy(alpha = 0.14f).compositeOver(colors.bgRaised),
                                                colors.cyber.copy(alpha = 0.09f).compositeOver(colors.bgRaised),
                                            ),
                                        )
                                    } else {
                                        Brush.linearGradient(listOf(colors.bgRaised, colors.bgRaised))
                                    }
                                    Box(
                                        modifier = Modifier
                                            .width(nodeWDp)
                                            .height(nodeHDp)
                                            .clip(RoundedCornerShape(9.dp))
                                            .background(liveFill)
                                            .border(
                                                width = if (isSelected) 1.65.dp else 1.2.dp,
                                                color = if (isSelected) colors.cyber else statusVisual.first,
                                                shape = RoundedCornerShape(9.dp),
                                            )
                                            .padding(horizontal = 7.dp, vertical = 3.dp),
                                    ) {
                                        Column(
                                            modifier = Modifier.fillMaxSize(),
                                            verticalArrangement = Arrangement.Center,
                                        ) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                horizontalArrangement = Arrangement.SpaceBetween,
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                Row(
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                                    modifier = Modifier.weight(1f).padding(end = 3.dp),
                                                ) {
                                                    Box(
                                                        modifier = Modifier
                                                            .size(5.dp)
                                                            .clip(CircleShape)
                                                            .background(statusVisual.first),
                                                    )
                                                    Text(
                                                        text = dispatch.callsign.ifBlank { dispatch.displayLabel },
                                                        style = AncillaTextStyles.captionMono.copy(
                                                            fontSize = if (layout.dense) 9.sp else 9.5.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                        ),
                                                        color = colors.fg,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                                Text(
                                                    text = if (isStale) "STALE" else shortMode(dispatch.mode),
                                                    style = AncillaTextStyles.microLabel.copy(fontSize = 8.sp),
                                                    color = if (isStale) colors.warnText else modeVisual.content,
                                                    maxLines = 1,
                                                )
                                            }
                                            val subtitleText = when {
                                                isStale -> "${clipFlowLabel(dispatch.displayLabel, 11)} · Stale"
                                                effectiveStatus.equals("running", ignoreCase = true) -> "${clipFlowLabel(dispatch.displayLabel, 12)} · Firing…"
                                                effectiveStatus.equals("queued", ignoreCase = true) -> "${clipFlowLabel(dispatch.displayLabel, 12)} · Queued"
                                                effectiveStatus.equals("failed", ignoreCase = true) -> "${clipFlowLabel(dispatch.displayLabel, 12)} · Failed"
                                                effectiveStatus.equals("timed_out", ignoreCase = true) -> "${clipFlowLabel(dispatch.displayLabel, 10)} · Timeout"
                                                effectiveStatus.equals("cancelled", ignoreCase = true) -> "${clipFlowLabel(dispatch.displayLabel, 11)} · Stopped"
                                                else -> dispatch.displayLabel
                                            }
                                            Text(
                                                text = subtitleText,
                                                style = AncillaTextStyles.captionMono.copy(
                                                    fontSize = if (layout.dense) 8.sp else 8.5.sp,
                                                ),
                                                color = when {
                                                    isStale -> colors.warnText
                                                    isRunning -> colors.cyberText
                                                    isFailed -> colors.dangerText
                                                    else -> colors.fgSubtle
                                                },
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                }
                            }

                            // 5. Standby nodes when waves.isEmpty()
                            layout.standbyNodes.forEach { stNode ->
                                val exec = stNode.executor
                                val modeVisual = resolveExecutionModeVisual(exec.mode, colors)
                                val nodeWDp = with(density) { stNode.width.toDp() }
                                val nodeHDp = with(density) { stNode.height.toDp() }
                                Box(
                                    modifier = Modifier
                                        .width(nodeWDp)
                                        .height(nodeHDp)
                                        .offset {
                                            IntOffset(
                                                (stNode.centerX - stNode.width / 2f).roundToInt(),
                                                (stNode.centerY - stNode.height / 2f).roundToInt(),
                                            )
                                        }
                                        .clip(RoundedCornerShape(9.dp))
                                        .background(colors.bgRaised)
                                        .border(1.15.dp, modeVisual.indicator.copy(alpha = 0.72f), RoundedCornerShape(9.dp))
                                        .padding(horizontal = 7.dp, vertical = 3.dp),
                                ) {
                                    Column(
                                        modifier = Modifier.fillMaxSize(),
                                        verticalArrangement = Arrangement.Center,
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Text(
                                                text = exec.callsign.ifBlank { exec.agentKey },
                                                style = AncillaTextStyles.captionMono.copy(
                                                    fontSize = 9.5.sp,
                                                    fontWeight = FontWeight.SemiBold,
                                                ),
                                                color = colors.fg,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f).padding(end = 3.dp),
                                            )
                                            Text(
                                                text = shortMode(exec.mode),
                                                style = AncillaTextStyles.microLabel.copy(fontSize = 8.sp),
                                                color = modeVisual.content,
                                                maxLines = 1,
                                            )
                                        }
                                        Text(
                                            text = exec.displayLabel,
                                            style = AncillaTextStyles.captionMono.copy(fontSize = 8.5.sp),
                                            color = colors.fgSubtle,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }

                            // 6. Emergence Synthesis Core Node (with SynthesisCoherence stability)
                            val synthWidthDp = with(density) { layout.synthWidth.toDp() }
                            val synthHeightDp = with(density) { layout.synthHeight.toDp() }
                            val synthBorderColor = when {
                                coherenceFragile -> colors.warn
                                synthDone -> colors.ok
                                synthActive -> colors.cyber
                                else -> colors.borderStrong
                            }
                            Surface(
                                color = colors.bgRaised,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(
                                    width = if (coherenceFragile || synthDone || synthActive) 1.45.dp else 1.15.dp,
                                    color = synthBorderColor,
                                ),
                                modifier = Modifier
                                    .width(synthWidthDp)
                                    .height(synthHeightDp)
                                    .offset {
                                        IntOffset(
                                            (layout.synthCenter.x - layout.synthWidth / 2f).roundToInt(),
                                            (layout.synthCenter.y - layout.synthHeight / 2f).roundToInt(),
                                        )
                                    },
                            ) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .padding(horizontal = 8.dp, vertical = 4.dp),
                                    verticalArrangement = Arrangement.Center,
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    Text(
                                        text = when {
                                            coherenceFragile -> "FRAGILE"
                                            coherence?.repaired == true -> "REPAIRED"
                                            synthDone -> "CONVERGED"
                                            synthActive -> "MERGING"
                                            else -> "EMERGENCE"
                                        },
                                        style = AncillaTextStyles.microLabel.copy(fontSize = 8.2.sp),
                                        color = when {
                                            coherenceFragile -> colors.warnText
                                            synthDone -> colors.okText
                                            synthActive -> colors.cyberText
                                            else -> colors.fgSubtle
                                        },
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = when {
                                            coherenceFragile -> "Check Coh."
                                            synthDone -> "Synthesis"
                                            synthActive -> "Synthesizing…"
                                            else -> "Synthesis"
                                        },
                                        style = AncillaTextStyles.captionMono.copy(
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        ),
                                        color = if (coherenceFragile || synthDone || synthActive) colors.fg else colors.fgMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }

                    // Earlier-Wave Participants Strip when >3 waves push an earlier specialist off the 3-wave canvas
                    if (layout.hasWaves && layout.priorWaveOnlyExecutors.isNotEmpty()) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(1.dp)
                                    .background(colors.border),
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Text(
                                    text = "PARTICIPATED IN EARLIER WAVE${if (layout.hiddenPriorWaves == 1) "" else "S"}:",
                                    style = AncillaTextStyles.microLabel.copy(fontSize = 9.5.sp),
                                    color = colors.okText,
                                    modifier = Modifier.align(Alignment.CenterVertically),
                                )
                                for (ex in layout.priorWaveOnlyExecutors) {
                                    RosterStripPill(executor = ex, colors = colors, isPriorParticipant = true)
                                }
                            }
                        }
                    }

                    // Standby Roster Strip when selected ensemble peers await upcoming waves
                    if (layout.hasWaves && layout.standbyExecutors.isNotEmpty()) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(1.dp)
                                    .background(colors.border),
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Text(
                                    text = if (isLive) "STANDBY FOR LATER WAVE:" else "UNSCHEDULED IN RUN:",
                                    style = AncillaTextStyles.microLabel.copy(fontSize = 9.5.sp),
                                    color = colors.fgSubtle,
                                    modifier = Modifier.align(Alignment.CenterVertically),
                                )
                                for (ex in layout.standbyExecutors) {
                                    RosterStripPill(executor = ex, colors = colors, isPriorParticipant = false)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RosterStripPill(
    executor: OrchestratorExecutorSummary,
    colors: AncillaExtendedColors,
    isPriorParticipant: Boolean,
) {
    val modeVisual = resolveExecutionModeVisual(executor.mode, colors)
    val bgColor = if (isPriorParticipant) {
        colors.okSoft.compositeOver(colors.bgRaised)
    } else {
        colors.bgRaised.copy(alpha = 0.72f)
    }
    val borderColor = if (isPriorParticipant) {
        colors.ok.copy(alpha = 0.38f)
    } else {
        colors.borderStrong
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(bgColor)
            .border(1.dp, borderColor, RoundedCornerShape(6.dp))
            .padding(horizontal = 7.dp, vertical = 3.dp),
    ) {
        if (isPriorParticipant) {
            Box(
                modifier = Modifier
                    .size(5.dp)
                    .clip(CircleShape)
                    .background(colors.ok),
            )
        }
        Text(
            text = executor.callsign.ifBlank { executor.agentKey },
            style = AncillaTextStyles.captionMono.copy(fontSize = 10.sp, fontWeight = FontWeight.SemiBold),
            color = colors.fg,
            maxLines = 1,
        )
        Text(
            text = executor.displayLabel,
            style = AncillaTextStyles.captionMono.copy(fontSize = 10.sp),
            color = if (isPriorParticipant) colors.fgMuted else colors.fgSubtle,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 130.dp),
        )
        Text(
            text = shortMode(executor.mode),
            style = AncillaTextStyles.microLabel.copy(fontSize = 9.sp),
            color = modeVisual.content,
            maxLines = 1,
            modifier = Modifier
                .clip(RoundedCornerShape(4.dp))
                .background(colors.bgSunken)
                .padding(horizontal = 4.dp, vertical = 1.dp),
        )
        if (executor.hasVision) {
            Icon(
                imageVector = Icons.Default.Visibility,
                contentDescription = "Vision capable",
                tint = colors.ionText,
                modifier = Modifier.size(11.dp),
            )
        }
    }
}

@Composable
internal fun WaveConnectorBeam(
    isLive: Boolean,
    colors: AncillaExtendedColors = LocalAncillaColors.current,
    modifier: Modifier = Modifier,
) {
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    var dropFraction by remember { mutableFloatStateOf(if (inspection && isLive) 0.48f else 0f) }
    LaunchedEffect(isLive, inspection, reducedMotion) {
        if (!isLive || inspection || reducedMotion) {
            dropFraction = if (inspection && isLive) 0.48f else 0f
            return@LaunchedEffect
        }
        var lastNs = 0L
        while (true) {
            withFrameNanos { frameNs ->
                if (lastNs != 0L) {
                    val dtSec = ((frameNs - lastNs) / 1_000_000_000f).coerceIn(0f, 0.06f)
                    dropFraction = (dropFraction + dtSec / 1.4f) % 1f
                }
                lastNs = frameNs
            }
        }
    }

    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .fillMaxWidth()
            .height(18.dp),
    ) {
        Canvas(
            modifier = Modifier
                .width(4.dp)
                .height(18.dp),
        ) {
            if (size.width <= 0f || size.height <= 0f) return@Canvas
            val cx = size.width / 2f
            drawLine(
                brush = Brush.verticalGradient(
                    listOf(
                        colors.brand.copy(alpha = 0.52f),
                        colors.cyber.copy(alpha = 0.58f),
                    ),
                ),
                start = Offset(cx, 0f),
                end = Offset(cx, size.height),
                strokeWidth = 2.dp.toPx(),
                cap = StrokeCap.Round,
            )
            if (isLive && !reducedMotion) {
                val dropLen = 9.dp.toPx()
                val yTop = (dropFraction * (size.height + dropLen)) - dropLen
                val yStart = yTop.coerceIn(0f, size.height)
                val yEnd = (yTop + dropLen).coerceIn(0f, size.height)
                if (yEnd > yStart + 0.5f) {
                    drawLine(
                        brush = Brush.verticalGradient(
                            colors = listOf(
                                Color.Transparent,
                                colors.cyber,
                                colors.photonCore,
                            ),
                            startY = yStart,
                            endY = yEnd,
                        ),
                        start = Offset(cx, yStart),
                        end = Offset(cx, yEnd),
                        strokeWidth = 2.2.dp.toPx(),
                        cap = StrokeCap.Round,
                    )
                }
            }
        }
    }
}

private fun resolveDispatchFlowStroke(
    status: String,
    mode: String,
    colors: AncillaExtendedColors,
): Pair<Color, Color> = when (status.lowercase(Locale.US)) {
    "running" -> colors.cyber to colors.cyberText
    "completed" -> colors.ok to colors.okText
    "failed", "timed_out" -> colors.danger to colors.dangerText
    "cancelled" -> colors.fgSubtle to colors.fgMuted
    else -> {
        val m = resolveExecutionModeVisual(mode, colors)
        m.indicator to m.content
    }
}
