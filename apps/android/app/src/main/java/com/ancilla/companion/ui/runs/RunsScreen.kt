package com.ancilla.companion.ui.runs

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountTree
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ancilla.companion.core.model.OrchestratorClaimPoolSummary
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorHypothesisSummary
import com.ancilla.companion.core.model.OrchestratorResilienceSummary
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorSynthesisCoherenceSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.components.AncillaHaloMark
import com.ancilla.companion.ui.components.RollingDigits
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.components.ancillaCardSurface
import com.ancilla.companion.ui.components.ancillaOrbitBorder
import com.ancilla.companion.ui.components.ancillaSunkenSurface
import com.ancilla.companion.ui.components.rememberAncillaReducedMotion
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.LocalAncillaColors
import java.util.Locale
import kotlin.math.roundToInt
import kotlin.math.roundToInt
import kotlinx.coroutines.delay

@Composable
fun RunsScreen(
    state: CompanionUiState,
    onRefreshRuns: () -> Unit,
) {
    RunsScreenContent(
        state = state,
        onRefreshRuns = onRefreshRuns,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun RunsScreenContent(
    state: CompanionUiState,
    onRefreshRuns: () -> Unit,
    initialFilter: RunFilter = RunFilter.ALL,
    initialQuery: String = "",
    initialHistoryExpanded: Boolean = false,
    initialTimelineOpen: Boolean = false,
    initialSelectedInspector: DispatchInspectorContext? = null,
) {
    val colors = LocalAncillaColors.current
    val haptics = LocalHapticFeedback.current
    val reducedMotion = rememberAncillaReducedMotion()

    var activeFilter by remember { mutableStateOf(initialFilter) }
    var searchQuery by remember { mutableStateOf(initialQuery) }
    var searchOpen by remember { mutableStateOf(initialQuery.isNotBlank()) }
    var earlierExpanded by remember { mutableStateOf(initialHistoryExpanded) }
    var inspectorContext by remember { mutableStateOf(initialSelectedInspector) }

    val counts = remember(state.orchestratorRuns) {
        countRunsByFilter(state.orchestratorRuns)
    }
    val filteredRuns = remember(state.orchestratorRuns, activeFilter, searchQuery) {
        filterOrchestratorRuns(state.orchestratorRuns, activeFilter, searchQuery)
    }
    val shouldCollapseEarlier = activeFilter == RunFilter.ALL && searchQuery.isBlank()
    val historySplit = remember(filteredRuns, shouldCollapseEarlier) {
        if (shouldCollapseEarlier) {
            splitEarlierRuns(filteredRuns)
        } else {
            RunHistorySplit(
                primaryRuns = filteredRuns,
                earlierRuns = emptyList(),
                earlierSummary = "",
            )
        }
    }

    val liveCount = counts.live

    Box(
        modifier = Modifier
            .fillMaxSize()
            .ancillaCanvasGlow(isDark = colors.isDark, colors = colors),
    ) {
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
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = "Run Monitor",
                                style = MaterialTheme.typography.headlineSmall,
                                color = colors.fg,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (liveCount > 0) {
                                Surface(
                                    color = colors.cyberSoft.compositeOver(colors.bgRaised),
                                    shape = RoundedCornerShape(50),
                                    border = BorderStroke(1.dp, colors.cyberLine),
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                    ) {
                                        AncillaHaloMark(size = 15.dp, animated = true)
                                        RollingDigits(
                                            value = "$liveCount live",
                                            style = AncillaTextStyles.microLabel,
                                            color = colors.cyberText,
                                        )
                                    }
                                }
                            }
                        }
                        Text(
                            text = when {
                                liveCount > 0 -> "$liveCount active · ${state.orchestratorRuns.size} orchestrated runs"
                                state.orchestratorRuns.isNotEmpty() -> "${state.orchestratorRuns.size} recent orchestrated runs"
                                state.connection.mode == ConnectionMode.OFFLINE -> "Connect to desktop to stream live runs"
                                else -> "Multi-model CALM-V orchestrator telemetry"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = if (liveCount > 0) colors.brandText else colors.fgMuted,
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
                                color = colors.cyberText,
                                modifier = Modifier.size(18.dp),
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Default.Refresh,
                                contentDescription = "Refresh orchestrator runs",
                                tint = if (state.connection.mode != ConnectionMode.OFFLINE) colors.fg else colors.fgSubtle,
                            )
                        }
                    }
                }
            }

            if (state.orchestratorRuns.isNotEmpty()) {
                item(key = "runs_filter_bar") {
                    RunFilterChipRow(
                        counts = counts,
                        activeFilter = activeFilter,
                        query = searchQuery,
                        searchOpen = searchOpen,
                        onSelectFilter = { activeFilter = it },
                        onToggleSearch = {
                            searchOpen = !searchOpen
                            if (!searchOpen) searchQuery = ""
                        },
                        onQueryChange = { searchQuery = it },
                        colors = colors,
                    )
                }
            }

            if (state.orchestratorRuns.isEmpty()) {
                item(key = "runs_empty") {
                    EmptyRunsStateCard(
                        isOffline = state.connection.mode == ConnectionMode.OFFLINE,
                        colors = colors,
                    )
                }
            } else if (filteredRuns.isEmpty()) {
                item(key = "runs_filtered_empty") {
                    FilteredEmptyRunsCard(
                        activeFilter = activeFilter,
                        query = searchQuery,
                        onClear = {
                            activeFilter = RunFilter.ALL
                            searchQuery = ""
                            searchOpen = false
                        },
                        colors = colors,
                    )
                }
            } else {
                itemsIndexed(
                    items = historySplit.primaryRuns,
                    key = { _, run -> "orch-${run.runId}" },
                ) { index, run ->
                    OrchestratorRunCard(
                        run = run,
                        initiallyExpanded = run.isLive || index == 0,
                        initialTimelineOpen = initialTimelineOpen && index == 0,
                        selectedDispatchId = inspectorContext?.takeIf { it.runId == run.runId }?.dispatch?.dispatchId,
                        onInspectDispatch = { ctx -> inspectorContext = ctx },
                        colors = colors,
                    )
                }

                if (historySplit.earlierRuns.isNotEmpty()) {
                    item(key = "earlier_runs_toggle") {
                        EarlierRunsToggle(
                            count = historySplit.earlierRuns.size,
                            summary = historySplit.earlierSummary,
                            expanded = earlierExpanded,
                            onToggle = { earlierExpanded = !earlierExpanded },
                            colors = colors,
                        )
                    }

                    if (earlierExpanded) {
                        itemsIndexed(
                            items = historySplit.earlierRuns,
                            key = { _, run -> "orch-earlier-${run.runId}" },
                        ) { _, run ->
                            OrchestratorRunCard(
                                run = run,
                                initiallyExpanded = false,
                                initialTimelineOpen = false,
                                selectedDispatchId = inspectorContext?.takeIf { it.runId == run.runId }?.dispatch?.dispatchId,
                                onInspectDispatch = { ctx -> inspectorContext = ctx },
                                colors = colors,
                            )
                        }
                    }
                }
            }
        }

        val activeInspector = inspectorContext
        if (activeInspector != null) {
            val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
            ModalBottomSheet(
                onDismissRequest = { inspectorContext = null },
                sheetState = sheetState,
                containerColor = colors.bgRaised,
                contentColor = colors.fg,
                dragHandle = {
                    Box(
                        modifier = Modifier
                            .padding(vertical = 10.dp)
                            .width(36.dp)
                            .height(4.dp)
                            .clip(RoundedCornerShape(50))
                            .background(colors.borderStrong),
                    )
                },
            ) {
                ArtifactInspectorSheetBody(
                    context = activeInspector,
                    onClose = { inspectorContext = null },
                    colors = colors,
                )
            }
        }
    }
}

@Composable
private fun EmptyRunsStateCard(
    isOffline: Boolean,
    colors: AncillaExtendedColors,
) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaCardSurface(
                cornerRadius = AncillaRadii.runCard,
                containerColor = colors.bgRaised,
                borderColor = colors.border,
                colors = colors,
            )
            .padding(18.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (isOffline) {
                    Icon(
                        imageVector = Icons.Default.Hub,
                        contentDescription = null,
                        tint = colors.brandText,
                        modifier = Modifier.size(22.dp),
                    )
                } else {
                    AncillaHaloMark(size = 23.dp, animated = true)
                }
                Text(
                    text = if (isOffline) "Run Monitor offline" else "No Orchestrator runs yet",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.fg,
                )
            }
            Text(
                text = if (isOffline) {
                    "Pair with Ancilla Desktop or restore your LAN/Tailnet connection to stream multi-model Orchestrator runs, Harbor E_strict checks, and convergence live."
                } else {
                    "Start a multi-model Orchestrator run on Ancilla Desktop to follow Lead-to-Specialist-to-Synthesis wave dispatch, cross-family verification, Harbor E_strict checks, and convergence live from your phone."
                },
                style = MaterialTheme.typography.bodyMedium,
                color = colors.fgMuted,
            )
        }
    }
}

@Composable
private fun FilteredEmptyRunsCard(
    activeFilter: RunFilter,
    query: String,
    onClear: () -> Unit,
    colors: AncillaExtendedColors,
) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaCardSurface(
                cornerRadius = AncillaRadii.runCard,
                containerColor = colors.bgRaised,
                borderColor = colors.border,
                colors = colors,
            )
            .padding(16.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(
                    text = "No matching runs",
                    style = MaterialTheme.typography.titleSmall,
                    color = colors.fg,
                )
                Text(
                    text = buildString {
                        append("Filter: ${activeFilter.label}")
                        if (query.isNotBlank()) append(" · \"$query\"")
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fgMuted,
                )
            }
            TextButton(
                onClick = onClear,
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text(
                    text = "Reset",
                    color = colors.brandText,
                    style = MaterialTheme.typography.labelLarge,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RunFilterChipRow(
    counts: RunFilterCounts,
    activeFilter: RunFilter,
    query: String,
    searchOpen: Boolean,
    onSelectFilter: (RunFilter) -> Unit,
    onToggleSearch: () -> Unit,
    onQueryChange: (String) -> Unit,
    colors: AncillaExtendedColors,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val filters = listOf(
                Triple(RunFilter.ALL, "All", counts.all),
                Triple(RunFilter.LIVE, "Live", counts.live),
                Triple(RunFilter.COMPLETED, "Completed", counts.completed),
                Triple(RunFilter.FAILED, "Failed", counts.failed),
            )
            for ((filter, label, count) in filters) {
                if (filter != RunFilter.ALL && count == 0 && activeFilter != filter) continue
                val isSelected = activeFilter == filter
                val bgColor = if (isSelected) {
                    colors.brandSoft.compositeOver(colors.bgRaised)
                } else {
                    colors.bgSunken
                }
                val borderColor = if (isSelected) colors.brandLine else colors.border
                val labelColor = when {
                    isSelected -> colors.fg
                    filter == RunFilter.FAILED && count > 0 -> colors.dangerText
                    filter == RunFilter.LIVE && count > 0 -> colors.cyberText
                    else -> colors.fgMuted
                }
                val countColor = if (isSelected) colors.fgMuted else colors.fgSubtle

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(50))
                        .background(bgColor)
                        .border(1.dp, borderColor, RoundedCornerShape(50))
                        .semantics {
                            selected = isSelected
                            contentDescription = "$label runs ($count)"
                        }
                        .clickable(role = Role.Tab) { onSelectFilter(filter) }
                        .padding(horizontal = 13.dp, vertical = 10.dp),
                ) {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = labelColor,
                        maxLines = 1,
                    )
                    RollingDigits(
                        value = count.toString(),
                        style = AncillaTextStyles.captionMono,
                        color = countColor,
                    )
                }
            }

            // Toggle search button (>= 48dp touch target)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(50))
                    .background(if (searchOpen) colors.cyberSoft.compositeOver(colors.bgRaised) else colors.bgSunken)
                    .border(1.dp, if (searchOpen) colors.cyberLine else colors.border, RoundedCornerShape(50))
                    .clickable(role = Role.Button, onClick = onToggleSearch)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.Search,
                    contentDescription = "Find agent or run",
                    tint = if (searchOpen) colors.cyberText else colors.fgMuted,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = if (searchOpen) "Search" else "Find",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (searchOpen) colors.cyberText else colors.fgMuted,
                    maxLines = 1,
                )
            }
        }

        if (searchOpen) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(AncillaRadii.promptWell))
                    .background(colors.bgSunken)
                    .border(1.dp, colors.cyberLine, RoundedCornerShape(AncillaRadii.promptWell))
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.Search,
                    contentDescription = null,
                    tint = colors.fgSubtle,
                    modifier = Modifier.size(16.dp),
                )
                Box(modifier = Modifier.weight(1f)) {
                    if (query.isEmpty()) {
                        Text(
                            text = "Find agent, callsign, model, or run prompt…",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgSubtle,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    BasicTextField(
                        value = query,
                        onValueChange = onQueryChange,
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodySmall.copy(color = colors.fg),
                        cursorBrush = SolidColor(colors.cyber),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (query.isNotEmpty()) {
                    IconButton(
                        onClick = { onQueryChange("") },
                    ) {
                        Icon(
                            imageVector = Icons.Default.Close,
                            contentDescription = "Clear search",
                            tint = colors.fgMuted,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun EarlierRunsToggle(
    count: Int,
    summary: String,
    expanded: Boolean,
    onToggle: () -> Unit,
    colors: AncillaExtendedColors,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(colors.bgRaised)
            .border(1.dp, colors.borderStrong, RoundedCornerShape(12.dp))
            .clickable(role = Role.Button, onClick = onToggle)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f).padding(end = 8.dp),
        ) {
            Icon(
                imageVector = Icons.Default.History,
                contentDescription = null,
                tint = colors.fgMuted,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = buildString {
                    append("$count earlier run${if (count == 1) "" else "s"}")
                    if (summary.isNotBlank()) append(" · $summary")
                },
                style = MaterialTheme.typography.labelMedium,
                color = colors.fgMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Text(
            text = if (expanded) "Hide" else "Show",
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
            color = colors.brandText,
            maxLines = 1,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OrchestratorRunCard(
    run: OrchestratorRunSummary,
    initiallyExpanded: Boolean,
    initialTimelineOpen: Boolean,
    selectedDispatchId: String?,
    onInspectDispatch: (DispatchInspectorContext) -> Unit,
    colors: AncillaExtendedColors,
) {
    val reducedMotion = rememberAncillaReducedMotion()
    var expanded by remember(run.runId) { mutableStateOf(initiallyExpanded) }
    var wavesCollapsed by remember(run.runId) { mutableStateOf(false) }
    var selectedWave by remember(run.runId) { mutableStateOf<Int?>(null) }
    var timelineExpanded by remember(run.runId) { mutableStateOf(initialTimelineOpen) }

    val statusVisual = resolveRunStatusVisual(run.status, colors)
    val isFailed = run.status.equals("failed", ignoreCase = true)
    val inactiveBorder = when {
        isFailed -> colors.danger.copy(alpha = 0.50f)
        run.isLive -> colors.cyber.copy(alpha = 0.28f)
        else -> colors.cyber.copy(alpha = 0.20f).compositeOver(colors.border)
    }

    val phaseItems = remember(run.waves, run.maxWaves, run.isLive, run.wave) {
        buildPhaseRailItems(run)
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaOrbitBorder(
                active = run.isLive,
                cornerRadius = AncillaRadii.runCard,
                durationMillis = AncillaMotion.DurOrbitRunCardMs,
                colors = colors,
            )
            .ancillaCardSurface(
                cornerRadius = AncillaRadii.runCard,
                containerColor = colors.bgRaised,
                borderColor = inactiveBorder,
                specularHighlight = true,
                colors = colors,
            )
            .then(if (reducedMotion) Modifier else Modifier.animateContentSize(AncillaMotion.SpatialGentleSize)),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(11.dp),
        ) {
            // 1. Top Telemetry Strip + Expandable Card Header (>= 48dp touch target)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(role = Role.Button) { expanded = !expanded }
                    .padding(vertical = 2.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.Top,
            ) {
                Column(
                    modifier = Modifier.weight(1f).padding(end = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        // Brand live glyph + ORCHESTRATOR label
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                            modifier = Modifier.padding(vertical = 2.dp),
                        ) {
                            if (run.isLive) {
                                AncillaHaloMark(size = 15.dp, animated = true)
                            } else {
                                Icon(
                                    imageVector = Icons.Default.AccountTree,
                                    contentDescription = null,
                                    tint = colors.brandText,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                            Text(
                                text = "ORCHESTRATOR",
                                style = AncillaTextStyles.microLabel,
                                color = colors.brandText,
                                maxLines = 1,
                            )
                        }

                        StatusChip(
                            label = statusVisual.containerLabel(run.status),
                            dotColor = statusVisual.indicator,
                            containerColor = statusVisual.container.compositeOver(colors.bgRaised),
                            contentColor = statusVisual.content,
                            borderColor = statusVisual.border,
                        )

                        RunMicroChip(
                            text = run.topologyName,
                            containerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
                            contentColor = colors.cyberText,
                            borderColor = colors.cyberLine,
                        )

                        RunMicroChip(
                            text = "Lead: ${run.lead.displayLabel}",
                            containerColor = colors.bgSunken,
                            contentColor = colors.fgMuted,
                            borderColor = colors.border,
                        )

                        if (run.executors.isNotEmpty()) {
                            RunMicroChip(
                                text = "${run.executors.size} executor${if (run.executors.size == 1) "" else "s"}",
                                containerColor = colors.bgSunken,
                                contentColor = colors.fgMuted,
                                borderColor = colors.border,
                            )
                        }

                        resolveTxnBadgeVisual(run.txnMode, colors)?.let { txnVisual ->
                            RunMicroChip(
                                text = run.txnBadgeLabel() ?: run.txnMode.orEmpty(),
                                containerColor = txnVisual.container.compositeOver(colors.bgRaised),
                                contentColor = txnVisual.content,
                                borderColor = txnVisual.border,
                            )
                        }

                        run.harborSummary?.let { harbor ->
                            val harborTone = RunMonitorFormatters.harborTone(harbor.status, harbor.hostEscapeDetected)
                            val harborVisual = resolveToneVisual(harborTone, colors)
                            val harborText = if (harbor.status.equals("passed", ignoreCase = true) && !harbor.hostEscapeDetected) {
                                if (harbor.executedTests != null) {
                                    "${harbor.stage} ${harbor.passedTests ?: 0}/${harbor.executedTests}"
                                } else {
                                    "${harbor.stage} Passed"
                                }
                            } else {
                                "${harbor.stage} ${RunMonitorFormatters.harborStatusLabel(run)}"
                            }
                            RunMicroChip(
                                text = harborText,
                                containerColor = harborVisual.container.compositeOver(colors.bgRaised),
                                contentColor = harborVisual.content,
                                borderColor = harborVisual.border,
                                leadingIcon = Icons.Default.Shield,
                            )
                        }

                        run.budgetLedger?.let { budget ->
                            if (budget.maxCostUsd != null || budget.maxTotalTokens != null || budget.exceeded) {
                                val text = when {
                                    budget.maxCostUsd != null -> String.format(
                                        Locale.US,
                                        "$%.3f/$%.2f",
                                        budget.estimatedCostUsd,
                                        budget.maxCostUsd,
                                    )
                                    budget.maxTotalTokens != null ->
                                        "${formatCompactTokens(budget.totalTokens)}/${formatCompactTokens(budget.maxTotalTokens)}"
                                    else -> "Budget exceeded"
                                }
                                val bVisual = if (budget.exceeded) {
                                    resolveToneVisual(RunTone.WARNING, colors)
                                } else {
                                    RunTokenPair(colors.bgSunken, colors.fgMuted, colors.border, colors.fgSubtle)
                                }
                                RunMicroChip(
                                    text = text,
                                    containerColor = bVisual.container.compositeOver(colors.bgRaised),
                                    contentColor = bVisual.content,
                                    borderColor = bVisual.border,
                                )
                            }
                        }
                    }

                    // Live phase / wave / elapsed / tokens readout
                    TelemetryReadoutLine(run = run, colors = colors)

                    Text(
                        text = run.prompt.ifBlank { "Orchestrated run ${run.runId.take(8)}" },
                        style = MaterialTheme.typography.titleSmall,
                        color = colors.fg,
                        maxLines = if (expanded) 6 else 2,
                        overflow = TextOverflow.Ellipsis,
                    )

                    run.sessionTitle?.takeIf { it.isNotBlank() }?.let { title ->
                        Text(
                            text = "Thread: $title · ${run.strategy}",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.fgMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                Icon(
                    imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                    contentDescription = if (expanded) "Collapse run" else "Expand run",
                    tint = colors.fgMuted,
                    modifier = Modifier.padding(top = 4.dp).size(22.dp),
                )
            }

            // 2. Optical Progress Conduit
            RunProgressConduit(run = run, colors = colors)

            // 3. Balanced KPI Strip
            RunKpiStrip(run = run, colors = colors)

            // 4. PhaseRail (Interactive wave capsules)
            if (phaseItems.isNotEmpty()) {
                PhaseRail(
                    items = phaseItems,
                    selectedWave = selectedWave,
                    onSelectWave = { waveNum ->
                        selectedWave = if (selectedWave == waveNum) null else waveNum
                        if (selectedWave != null) {
                            expanded = true
                            wavesCollapsed = false
                        }
                    },
                    colors = colors,
                )
            }

            // 5. Synergy Pills
            if (run.synergiesTriggered.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    for (syn in run.synergiesTriggered) {
                        RunMicroChip(
                            text = syn,
                            containerColor = colors.brandSoft.compositeOver(colors.bgRaised),
                            contentColor = colors.brandText,
                            borderColor = colors.brandLine,
                            leadingIcon = Icons.Default.Shield,
                        )
                    }
                }
            }

            // 6. Change-Resilience & State Epoch Strip
            run.resilience?.let { res ->
                if (
                    res.stateEpoch > 1 ||
                    res.activeRegime != "coordinated-team" ||
                    res.recoveryCount > 0 ||
                    res.recoveryDecisions.isNotEmpty() ||
                    res.hedgeDriftSuspended
                ) {
                    ResilienceStrip(resilience = res, colors = colors)
                }
            }

            // 6b. Harbor Integrity / Tamper Shield
            run.harborSummary?.let { harbor ->
                if (harbor.hostEscapeDetected || harbor.tamperedPaths.isNotEmpty() || harbor.status.equals("tampered", ignoreCase = true)) {
                    HarborAlertBanner(
                        hostEscapeDetected = harbor.hostEscapeDetected,
                        tamperedPaths = harbor.tamperedPaths,
                        colors = colors,
                    )
                }
            }

            // 7. Epistemic Convergence Strip
            run.convergence?.let { conv ->
                ConvergenceStrip(convergence = conv, colors = colors)
            }

            // 7b. Fault Lines & Contested Hypotheses Strip
            val openFaults = run.claimPool?.faultLines?.filter { !it.status.equals("resolved", ignoreCase = true) }.orEmpty()
            val tensionHypotheses = run.hypotheses.filter {
                it.status.equals("contested", ignoreCase = true) || it.status.equals("falsified", ignoreCase = true)
            }
            if (openFaults.isNotEmpty() || tensionHypotheses.isNotEmpty()) {
                FaultLinesAndHypothesesStrip(
                    claimPool = run.claimPool,
                    hypotheses = tensionHypotheses,
                    colors = colors,
                )
            }

            // 7c. Synthesis Coherence Strip
            run.synthesisCoherence?.let { coh ->
                SynthesisCoherenceStrip(coherence = coh, colors = colors)
            }

            // 8. Multi-Wave Intelligence Emergence Flow Canvas
            if (run.executors.isNotEmpty() || run.waves.isNotEmpty() || run.isLive) {
                OrchestratorLiveFlowPanel(
                    run = run,
                    selectedDispatchId = selectedDispatchId,
                    onSelectDispatch = { dispatchId ->
                        expanded = true
                        wavesCollapsed = false
                        findDispatchInspectorContext(run, dispatchId)?.let { ctx ->
                            selectedWave = ctx.waveNumber
                            onInspectDispatch(ctx)
                        }
                    },
                    colors = colors,
                )
            }

            // 9. Wave Sequence Timeline (Gantt w/ compacted gutter + 135°/45° hatches)
            if (run.waves.isNotEmpty()) {
                RunTimelinePanel(
                    run = run,
                    expanded = timelineExpanded,
                    onToggleExpanded = { timelineExpanded = !timelineExpanded },
                    colors = colors,
                )
            }

            // 10. Failure / Partial Banner
            run.failure?.takeIf { it.isNotBlank() }?.let { err ->
                val bannerVisual = if (isFailed) {
                    resolveToneVisual(RunTone.NEGATIVE, colors)
                } else {
                    resolveToneVisual(RunTone.WARNING, colors)
                }
                Row(
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(bannerVisual.container.compositeOver(colors.bgRaised))
                        .border(1.dp, bannerVisual.border, RoundedCornerShape(10.dp))
                        .padding(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.ErrorOutline,
                        contentDescription = null,
                        tint = bannerVisual.content,
                        modifier = Modifier.padding(top = 1.dp).size(15.dp),
                    )
                    Text(
                        text = err,
                        style = MaterialTheme.typography.bodySmall,
                        color = bannerVisual.content,
                    )
                }
            }

            // 11. Expandable Execution DAG & Synthesis
            AnimatedVisibility(
                visible = expanded,
                enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
                exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (run.waves.isNotEmpty()) {
                        HorizontalDivider(color = colors.border)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(role = Role.Button) { wavesCollapsed = !wavesCollapsed }
                                .padding(horizontal = 4.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.weight(1f).padding(end = 8.dp),
                            ) {
                                Icon(
                                    imageVector = if (wavesCollapsed) Icons.Default.ExpandMore else Icons.Default.ExpandLess,
                                    contentDescription = if (wavesCollapsed) "Show Execution DAG" else "Hide Execution DAG",
                                    tint = colors.fgMuted,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = "Execution DAG (${run.waves.size} wave${if (run.waves.size == 1) "" else "s"})",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = colors.brandText,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Text(
                                text = "Tap any agent to inspect",
                                style = AncillaTextStyles.captionMono.copy(fontSize = 10.sp),
                                color = colors.fgSubtle,
                                maxLines = 1,
                            )
                        }

                        if (!wavesCollapsed) {
                            Column(verticalArrangement = Arrangement.spacedBy(0.dp)) {
                                run.waves.forEachIndexed { wIdx, wave ->
                                    val isLatestWave = wIdx == run.waves.lastIndex
                                    val hasActiveOrFailed = wave.dispatches.any { d ->
                                        (run.isLive && d.status.equals("running", ignoreCase = true)) ||
                                            d.status.equals("failed", ignoreCase = true) ||
                                            d.status.equals("timed_out", ignoreCase = true)
                                    }
                                    val isSelectedWave = selectedWave == wave.wave
                                    WaveDetailCard(
                                        wave = wave,
                                        isRunLive = run.isLive,
                                        executors = run.executors,
                                        selectedDispatchId = selectedDispatchId,
                                        forceExpanded = isSelectedWave,
                                        defaultCollapsed = run.waves.size > 1 && !isLatestWave && !hasActiveOrFailed && !isSelectedWave,
                                        onInspectDispatch = { dispatch ->
                                            val matchedExec = matchExecutorForDispatch(dispatch, run.executors)
                                            onInspectDispatch(
                                                DispatchInspectorContext(
                                                    runId = run.runId,
                                                    waveNumber = wave.wave,
                                                    waveKind = wave.kind,
                                                    waveGoal = wave.goal,
                                                    dispatch = dispatch,
                                                    executor = matchedExec,
                                                    isRunLive = run.isLive,
                                                ),
                                            )
                                        },
                                        colors = colors,
                                    )
                                    if (wIdx < run.waves.lastIndex) {
                                        WaveConnectorBeam(isLive = run.isLive, colors = colors)
                                    }
                                }
                            }
                        }
                    } else if (run.isLive) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.bgSunken)
                                .border(1.dp, colors.border, RoundedCornerShape(10.dp))
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            AncillaHaloMark(size = 15.dp, animated = true)
                            Text(
                                text = "${run.lead.displayLabel} is analyzing your mission against the ${run.executors.size}-agent blueprint…",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.fgMuted,
                            )
                        }
                    }

                    run.synthesisPreview?.takeIf { it.isNotBlank() }?.let { preview ->
                        FoldableSynthesisCard(
                            leadLabel = run.lead.displayLabel,
                            synthesisPreview = preview,
                            colors = colors,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TelemetryReadoutLine(
    run: OrchestratorRunSummary,
    colors: AncillaExtendedColors,
) {
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    var elapsedMs by remember(run.runId, run.startedAt, run.endedAt, run.isLive) {
        mutableStateOf(resolveRunElapsedMs(run))
    }
    LaunchedEffect(run.runId, run.isLive, inspection, reducedMotion) {
        if (run.isLive && !inspection && !reducedMotion) {
            while (true) {
                delay(1_000L)
                elapsedMs = resolveRunElapsedMs(run)
            }
        }
    }

    val phaseOrStatusText = if (run.isLive) {
        humanPhase(run.phase)
    } else {
        humanStatus(run.status)
    }
    val phaseColor = when {
        run.status.equals("failed", ignoreCase = true) -> colors.dangerText
        run.isLive -> colors.cyberText
        run.status.equals("completed", ignoreCase = true) -> colors.okText
        else -> colors.fgMuted
    }

    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = phaseOrStatusText,
            style = AncillaTextStyles.captionMono.copy(fontWeight = FontWeight.SemiBold),
            color = phaseColor,
            maxLines = 1,
        )
        if (run.wave > 0) {
            val shownWave = if (run.isLive) run.wave else minOf(run.wave, run.waves.size.coerceAtLeast(run.wave))
            Text(
                text = "· W$shownWave/${run.maxWaves.coerceAtLeast(1)}",
                style = AncillaTextStyles.captionMono,
                color = colors.fgSubtle,
                maxLines = 1,
            )
        }
        elapsedMs?.let { ms ->
            Text(
                text = "· ${formatDurationShort(ms)}",
                style = AncillaTextStyles.captionMono,
                color = colors.fgSubtle,
                maxLines = 1,
            )
        }
        run.budgetLedger?.totalTokens?.takeIf { it > 0L }?.let { tok ->
            Text(
                text = "· ${formatCompactTokens(tok)}",
                style = AncillaTextStyles.captionMono,
                color = colors.fgSubtle,
                maxLines = 1,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ResilienceStrip(
    resilience: OrchestratorResilienceSummary,
    colors: AncillaExtendedColors,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaSunkenSurface(
                cornerRadius = 10.dp,
                containerColor = colors.bgSunken.copy(alpha = 0.72f).compositeOver(colors.bgRaised),
                borderColor = colors.border,
                colors = colors,
            )
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = "EPOCH E${resilience.stateEpoch} · ${if (resilience.validUnderLatestState) "VALID LATEST STATE" else "NEEDS REPAIR"}",
                style = AncillaTextStyles.microLabel,
                color = if (resilience.validUnderLatestState) colors.okText else colors.warnText,
            )
            Text(
                text = "Regime: ${resilience.activeRegime}",
                style = AncillaTextStyles.captionMono,
                color = colors.fgMuted,
            )
            val recTotal = maxOf(resilience.recoveryCount, resilience.recoveryDecisions.size)
            if (recTotal > 0) {
                Text(
                    text = "$recTotal recover${if (recTotal == 1) "y" else "ies"}",
                    style = AncillaTextStyles.captionMono,
                    color = colors.cyberText,
                )
            }
            if (resilience.hedgeDriftSuspended) {
                RunMicroChip(
                    text = "Drift-Paused",
                    containerColor = colors.warnSoft.compositeOver(colors.bgRaised),
                    contentColor = colors.warnText,
                    borderColor = colors.warnLine,
                )
            }
        }
        if (resilience.recoveryDecisions.isNotEmpty()) {
            resilience.recoveryDecisions.take(3).forEach { dec ->
                Text(
                    text = buildString {
                        append("E${dec.epoch} · ${dec.action.ifBlank { "recovery" }}")
                        if (dec.blastRadius > 0.0) append(" (blast ${(dec.blastRadius * 100.0).roundToInt()}%)")
                        if (dec.rationale.isNotBlank()) append(": ${dec.rationale}")
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.fgSubtle,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun HarborAlertBanner(
    hostEscapeDetected: Boolean,
    tamperedPaths: List<String>,
    colors: AncillaExtendedColors,
) {
    val errVisual = resolveToneVisual(RunTone.NEGATIVE, colors)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaSunkenSurface(
                cornerRadius = 10.dp,
                containerColor = errVisual.container.compositeOver(colors.bgRaised),
                borderColor = errVisual.border,
                colors = colors,
            )
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = Icons.Default.Shield,
                contentDescription = null,
                tint = errVisual.content,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = when {
                    hostEscapeDetected -> "HARBOR INTEGRITY SHIELD · HOST ESCAPE DETECTED"
                    tamperedPaths.isNotEmpty() -> "HARBOR INTEGRITY SHIELD · ${tamperedPaths.size} TAMPERED PATH${if (tamperedPaths.size == 1) "" else "S"}"
                    else -> "HARBOR INTEGRITY SHIELD · TAMPER DETECTED"
                },
                style = AncillaTextStyles.microLabel,
                color = errVisual.content,
            )
        }
        if (tamperedPaths.isNotEmpty()) {
            Text(
                text = tamperedPaths.take(4).joinToString(", ") +
                    if (tamperedPaths.size > 4) " (+${tamperedPaths.size - 4} more)" else "",
                style = AncillaTextStyles.captionMono,
                color = colors.fgMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun FaultLinesAndHypothesesStrip(
    claimPool: OrchestratorClaimPoolSummary?,
    hypotheses: List<OrchestratorHypothesisSummary>,
    colors: AncillaExtendedColors,
) {
    val openFaults = claimPool?.faultLines?.filter { !it.status.equals("resolved", ignoreCase = true) }.orEmpty()
    val hasFalsified = hypotheses.any { it.status.equals("falsified", ignoreCase = true) } ||
        openFaults.any { it.severity.equals("high", ignoreCase = true) }
    val toneColor = if (hasFalsified) colors.dangerText else colors.warnText
    val borderColor = if (hasFalsified) colors.danger.copy(alpha = 0.42f) else colors.warnLine
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaSunkenSurface(
                cornerRadius = 10.dp,
                containerColor = (if (hasFalsified) colors.dangerSoft else colors.warnSoft).compositeOver(colors.bgRaised),
                borderColor = borderColor,
                colors = colors,
            )
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = buildString {
                append("EPISTEMIC TENSION")
                if (openFaults.isNotEmpty()) append(" · ${openFaults.size} FAULT LINE${if (openFaults.size == 1) "" else "S"}")
                if (hypotheses.isNotEmpty()) append(" · ${hypotheses.size} CONTESTED")
            },
            style = AncillaTextStyles.microLabel,
            color = toneColor,
        )
        openFaults.take(3).forEach { fl ->
            Text(
                text = "[${fl.severity.uppercase(Locale.US)}] ${fl.topic}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.fg,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        hypotheses.take(2).forEach { h ->
            Text(
                text = "${h.status.uppercase(Locale.US)}: ${h.statement}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.fgMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SynthesisCoherenceStrip(
    coherence: OrchestratorSynthesisCoherenceSummary,
    colors: AncillaExtendedColors,
) {
    val fragile = (!coherence.passed || coherence.unresolvedFaultLinesCount > 0 || coherence.fragmentationRiskScore >= 0.45) &&
        !coherence.repaired
    val statusColor = when {
        fragile -> colors.warnText
        coherence.repaired -> colors.cyberText
        else -> colors.okText
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaSunkenSurface(
                cornerRadius = 10.dp,
                containerColor = colors.bgSunken.copy(alpha = 0.72f).compositeOver(colors.bgRaised),
                borderColor = if (fragile) colors.warnLine else colors.border,
                colors = colors,
            )
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = when {
                    coherence.repaired -> "COHERENCE · REPAIRED"
                    coherence.passed -> "COHERENCE · VERIFIED"
                    else -> "COHERENCE · WARNING"
                },
                style = AncillaTextStyles.microLabel,
                color = statusColor,
            )
            Text(
                text = "Frag ${finitePercent(coherence.fragmentationRiskScore)}%",
                style = AncillaTextStyles.captionMono,
                color = if (coherence.fragmentationRiskScore >= 0.45) colors.warnText else colors.fgMuted,
            )
            Text(
                text = "Recall ${finitePercent(coherence.unsharedEvidenceRecall)}%",
                style = AncillaTextStyles.captionMono,
                color = colors.fgMuted,
            )
            if (coherence.unresolvedFaultLinesCount > 0) {
                Text(
                    text = "${coherence.unresolvedFaultLinesCount} open fault",
                    style = AncillaTextStyles.captionMono.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.warnText,
                )
            }
        }
        if (coherence.detectedIssues.isNotEmpty()) {
            Text(
                text = coherence.detectedIssues.take(2).joinToString(" · "),
                style = MaterialTheme.typography.labelSmall,
                color = colors.fgSubtle,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

private fun finitePercent(fraction: Double): Int =
    if (fraction.isFinite()) (fraction.coerceIn(0.0, 1.0) * 100.0).roundToInt() else 0

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ConvergenceStrip(
    convergence: OrchestratorConvergenceSummary,
    colors: AncillaExtendedColors,
) {
    val statusColor = when (convergence.status.lowercase(Locale.US)) {
        "converged" -> colors.okText
        "diverging" -> colors.dangerText
        "refining" -> colors.warnText
        else -> colors.cyberText
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.bgSunken.copy(alpha = 0.72f).compositeOver(colors.bgRaised))
            .border(1.dp, colors.border, RoundedCornerShape(10.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = "CONVERGENCE ${convergence.scorePercent()}% · ${convergence.status.uppercase(Locale.US)}",
                style = AncillaTextStyles.microLabel,
                color = statusColor,
            )
            Text(
                text = "Verify ${finitePercent(convergence.verificationCoverage)}%",
                style = AncillaTextStyles.captionMono,
                color = colors.fgMuted,
            )
            Text(
                text = "Agree ${finitePercent(convergence.agreementScore)}%",
                style = AncillaTextStyles.captionMono,
                color = colors.fgMuted,
            )
            Text(
                text = "Diversity ${finitePercent(convergence.diversityScore)}%",
                style = AncillaTextStyles.captionMono,
                color = colors.fgMuted,
            )
            Text(
                text = "Mission ${finitePercent(convergence.missionCoverage)}%",
                style = AncillaTextStyles.captionMono,
                color = colors.fgMuted,
            )
            convergence.certaintyScore?.let { cert ->
                Text(
                    text = "Certainty ${finitePercent(cert)}%",
                    style = AncillaTextStyles.captionMono,
                    color = colors.fgMuted,
                )
            }
            if (convergence.unresolvedContradictions > 0) {
                Text(
                    text = "${convergence.unresolvedContradictions} contradiction${if (convergence.unresolvedContradictions == 1) "" else "s"}",
                    style = AncillaTextStyles.captionMono.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.dangerText,
                )
            }
            if (convergence.openUncertainties > 0) {
                Text(
                    text = "${convergence.openUncertainties} uncertaint${if (convergence.openUncertainties == 1) "y" else "ies"}",
                    style = AncillaTextStyles.captionMono,
                    color = colors.warnText,
                )
            }
        }
        if (convergence.recommendation.isNotBlank()) {
            Text(
                text = "Recommendation: ${convergence.recommendation.replace('-', ' ')}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.fgSubtle,
            )
        }
    }
}

@Composable
private fun WaveDetailCard(
    wave: OrchestratorWaveSummary,
    isRunLive: Boolean,
    executors: List<OrchestratorExecutorSummary>,
    selectedDispatchId: String?,
    forceExpanded: Boolean,
    defaultCollapsed: Boolean,
    onInspectDispatch: (OrchestratorDispatchSummary) -> Unit,
    colors: AncillaExtendedColors,
) {
    val reducedMotion = rememberAncillaReducedMotion()
    var userExpanded by remember(wave.wave, wave.kind) { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(forceExpanded) {
        if (forceExpanded) {
            userExpanded = true
        }
    }
    val isOpen = userExpanded ?: !defaultCollapsed
    val orderedDispatches = remember(wave.dispatches, executors) {
        RunMonitorFormatters.orderDispatchesByRoster(wave.dispatches, executors)
    }
    val completedCount = orderedDispatches.count { it.status.equals("completed", ignoreCase = true) }
    val runningCount = if (isRunLive) {
        orderedDispatches.count { it.status.equals("running", ignoreCase = true) }
    } else {
        0
    }
    val failedCount = orderedDispatches.count {
        it.status.equals("failed", ignoreCase = true) || it.status.equals("timed_out", ignoreCase = true)
    }
    val summaryText = when {
        runningCount > 0 -> "$runningCount firing"
        failedCount > 0 -> "$failedCount failed"
        wave.dispatches.isNotEmpty() -> "$completedCount/${wave.dispatches.size} done"
        else -> "0 spec"
    }
    val summaryColor = when {
        runningCount > 0 -> colors.cyberText
        failedCount > 0 -> colors.dangerText
        else -> colors.okText
    }

    Surface(
        color = colors.bgSunken.copy(alpha = 0.72f).compositeOver(colors.bgRaised),
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, if (forceExpanded) colors.cyberLine else colors.border),
        modifier = Modifier
            .fillMaxWidth()
            .then(if (reducedMotion) Modifier else Modifier.animateContentSize(AncillaMotion.SpatialGentleSize)),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) { userExpanded = !isOpen }
                    .padding(horizontal = 2.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.weight(1f).padding(end = 8.dp),
                ) {
                    Icon(
                        imageVector = if (isOpen) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                        contentDescription = if (isOpen) "Collapse wave" else "Expand wave",
                        tint = colors.fgMuted,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = "W${wave.wave} · ${wave.kind.replaceFirstChar { it.uppercaseChar() }}",
                        style = MaterialTheme.typography.labelLarge,
                        color = colors.fg,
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
                    color = colors.fgMuted,
                    maxLines = if (isOpen) 3 else 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(horizontal = 2.dp),
                )
            }
            AnimatedVisibility(
                visible = isOpen,
                enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
                exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
            ) {
                Column(
                    modifier = Modifier.padding(bottom = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (d in orderedDispatches) {
                        DispatchRow(
                            dispatch = d,
                            isRunLive = isRunLive,
                            executor = matchExecutorForDispatch(d, executors),
                            isSelected = selectedDispatchId == d.dispatchId,
                            onClick = { onInspectDispatch(d) },
                            colors = colors,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DispatchRow(
    dispatch: OrchestratorDispatchSummary,
    isRunLive: Boolean,
    executor: OrchestratorExecutorSummary?,
    isSelected: Boolean,
    onClick: () -> Unit,
    colors: AncillaExtendedColors,
) {
    val modeVisual = resolveExecutionModeVisual(dispatch.mode, colors)
    val isRunning = isRunLive && dispatch.status.equals("running", ignoreCase = true)
    val effectiveStatus = effectiveDispatchStatus(dispatch.status, isRunLive)
    val isFailed = effectiveStatus.equals("failed", ignoreCase = true) ||
        effectiveStatus.equals("timed_out", ignoreCase = true)
    val dotColor = when (effectiveStatus.lowercase(Locale.US)) {
        "running" -> colors.cyber
        "completed" -> colors.ok
        "failed", "timed_out" -> colors.danger
        else -> colors.fgSubtle
    }
    val borderColor = when {
        isSelected -> colors.cyber
        isFailed -> colors.danger.copy(alpha = 0.45f)
        else -> colors.border
    }

    Surface(
        color = colors.bgRaised,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(if (isSelected) 1.5.dp else 1.dp, borderColor),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .semantics {
                contentDescription = "Inspect dispatch ${dispatch.callsign}"
            }
            .clickable(role = Role.Button, onClick = onClick),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                    modifier = Modifier.weight(1f).padding(end = 6.dp),
                ) {
                    if (isRunning) {
                        AncillaHaloMark(size = 15.dp, animated = true)
                    } else {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(dotColor),
                        )
                    }
                    Text(
                        text = RunMonitorFormatters.formatDispatchTitle(dispatch.callsign, dispatch.displayLabel),
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (dispatch.toolCalls > 0) {
                    Text(
                        text = "${dispatch.toolCalls} tools",
                        style = AncillaTextStyles.numericMono,
                        color = colors.fgMuted,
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
                    containerColor = modeVisual.container.compositeOver(colors.bgRaised),
                    contentColor = modeVisual.content,
                    borderColor = modeVisual.border,
                )
                if (executor != null && RunMonitorFormatters.isNonCloudLocality(executor.locality)) {
                    RunMicroChip(
                        text = executor.locality,
                        containerColor = colors.bgSunken,
                        contentColor = colors.fgMuted,
                        borderColor = colors.border,
                    )
                }
                if (executor?.hasVision == true) {
                    RunMicroChip(
                        text = "Vision",
                        containerColor = colors.ionSoft.compositeOver(colors.bgRaised),
                        contentColor = colors.ionText,
                        borderColor = colors.ionLine,
                        leadingIcon = Icons.Default.Visibility,
                    )
                }
                if (dispatch.abortedStale) {
                    val staleVisual = resolveToneVisual(RunTone.WARNING, colors)
                    RunMicroChip(
                        text = "aborted stale",
                        containerColor = staleVisual.container.compositeOver(colors.bgRaised),
                        contentColor = staleVisual.content,
                        borderColor = staleVisual.border,
                    )
                }
                if (dispatch.status.equals("timed_out", ignoreCase = true)) {
                    val failVisual = resolveToneVisual(RunTone.NEGATIVE, colors)
                    RunMicroChip(
                        text = "timed out",
                        containerColor = failVisual.container.compositeOver(colors.bgRaised),
                        contentColor = failVisual.content,
                        borderColor = failVisual.border,
                    )
                }
                dispatch.verdict?.takeIf { it.isNotBlank() }?.let { verdict ->
                    val vVisual = resolveToneVisual(RunMonitorFormatters.verdictTone(verdict), colors)
                    RunMicroChip(
                        text = verdict,
                        containerColor = vVisual.container.compositeOver(colors.bgRaised),
                        contentColor = vVisual.content,
                        borderColor = vVisual.border,
                    )
                }
            }

            dispatch.activity?.takeIf { it.isNotBlank() }?.let { act ->
                Text(
                    text = act,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fgMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            dispatch.error?.takeIf { it.isNotBlank() }?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.dangerText,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun FoldableSynthesisCard(
    leadLabel: String,
    synthesisPreview: String,
    colors: AncillaExtendedColors,
) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val lineCount = remember(synthesisPreview) { synthesisPreview.lines().size }
    val isLong = lineCount > 8 || synthesisPreview.length > 260
    var synthesisExpanded by remember(synthesisPreview) { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_600L)
            copied = false
        }
    }

    HorizontalDivider(color = colors.border)
    Surface(
        color = colors.bgSunken.copy(alpha = 0.85f).compositeOver(colors.bgRaised),
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, colors.brandLine),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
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
                        imageVector = Icons.Default.Shield,
                        contentDescription = null,
                        tint = colors.brandText,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "EMERGENT SYNTHESIS · $leadLabel",
                        style = AncillaTextStyles.microLabel,
                        color = colors.brandText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) {
                            haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                            copyTextToClipboard(context, "Emergent Synthesis", synthesisPreview)
                            copied = true
                        }
                        .padding(horizontal = 8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.ContentCopy,
                        contentDescription = "Copy synthesis",
                        tint = if (copied) colors.okText else colors.fgMuted,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = if (copied) "Copied" else "Copy",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (copied) colors.okText else colors.fgMuted,
                    )
                }
            }

            Box(modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = synthesisPreview,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fg,
                    maxLines = if (isLong && !synthesisExpanded) 6 else Int.MAX_VALUE,
                    overflow = TextOverflow.Ellipsis,
                )
                if (isLong && !synthesisExpanded) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .height(28.dp)
                            .background(
                                Brush.verticalGradient(
                                    listOf(
                                        Color.Transparent,
                                        colors.bgSunken.copy(alpha = 0.85f).compositeOver(colors.bgRaised),
                                    ),
                                ),
                            ),
                    )
                }
            }

            if (isLong) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) { synthesisExpanded = !synthesisExpanded }
                        .padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = if (synthesisExpanded) "Show less" else "Read full synthesis ($lineCount lines)",
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.brandText,
                    )
                }
            }
        }
    }
}

internal fun effectiveDispatchStatus(
    status: String,
    isRunLive: Boolean,
): String = if (!isRunLive && status.equals("running", ignoreCase = true)) {
    "cancelled"
} else {
    status
}

internal data class DispatchInspectorContext(
    val runId: String,
    val waveNumber: Int,
    val waveKind: String,
    val waveGoal: String,
    val dispatch: OrchestratorDispatchSummary,
    val executor: OrchestratorExecutorSummary?,
    val isRunLive: Boolean = true,
)

internal fun findDispatchInspectorContext(
    run: OrchestratorRunSummary,
    dispatchId: String,
): DispatchInspectorContext? {
    for (wave in run.waves) {
        val d = wave.dispatches.firstOrNull { it.dispatchId == dispatchId }
        if (d != null) {
            return DispatchInspectorContext(
                runId = run.runId,
                waveNumber = wave.wave,
                waveKind = wave.kind,
                waveGoal = wave.goal,
                dispatch = d,
                executor = matchExecutorForDispatch(d, run.executors),
                isRunLive = run.isLive,
            )
        }
    }
    return null
}

private fun matchExecutorForDispatch(
    dispatch: OrchestratorDispatchSummary,
    executors: List<OrchestratorExecutorSummary>,
): OrchestratorExecutorSummary? {
    val cs = dispatch.callsign.trim().lowercase(Locale.US)
    if (cs.isEmpty()) return null
    return executors.firstOrNull { it.callsign.trim().lowercase(Locale.US) == cs }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ArtifactInspectorSheetBody(
    context: DispatchInspectorContext,
    onClose: () -> Unit,
    colors: AncillaExtendedColors = LocalAncillaColors.current,
    modifier: Modifier = Modifier,
) {
    val dispatch = context.dispatch
    val executor = context.executor
    val androidContext = LocalContext.current
    var copied by remember(dispatch.dispatchId) { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_600L)
            copied = false
        }
    }

    val effectiveStatus = effectiveDispatchStatus(dispatch.status, context.isRunLive)
    val statusVisual = resolveRunStatusVisual(effectiveStatus, colors)
    val modeVisual = resolveExecutionModeVisual(dispatch.mode, colors)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 18.dp, vertical = 8.dp)
            .padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Header row
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(
                    text = RunMonitorFormatters.formatDispatchTitle(dispatch.callsign, dispatch.displayLabel),
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.fg,
                )
                Text(
                    text = "W${context.waveNumber} · ${context.waveKind.replaceFirstChar { it.uppercaseChar() }}",
                    style = AncillaTextStyles.captionMono,
                    color = colors.cyberText,
                )
            }

            IconButton(onClick = onClose) {
                Icon(
                    imageVector = Icons.Default.Close,
                    contentDescription = "Close inspector",
                    tint = colors.fgMuted,
                )
            }
        }

        // Metadata badges
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            RunMicroChip(
                text = dispatch.dispatchId.ifBlank { "dispatch" },
                containerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
                contentColor = colors.cyberText,
                borderColor = colors.cyberLine,
            )
            StatusChip(
                label = statusVisual.containerLabel(effectiveStatus),
                dotColor = statusVisual.indicator,
                containerColor = statusVisual.container.compositeOver(colors.bgRaised),
                contentColor = statusVisual.content,
                borderColor = statusVisual.border,
            )
            RunMicroChip(
                text = shortMode(dispatch.mode),
                containerColor = modeVisual.container.compositeOver(colors.bgRaised),
                contentColor = modeVisual.content,
                borderColor = modeVisual.border,
            )
            dispatch.verdict?.takeIf { it.isNotBlank() }?.let { verdict ->
                val vVisual = resolveToneVisual(RunMonitorFormatters.verdictTone(verdict), colors)
                RunMicroChip(
                    text = "Verdict: $verdict",
                    containerColor = vVisual.container.compositeOver(colors.bgRaised),
                    contentColor = vVisual.content,
                    borderColor = vVisual.border,
                )
            }
            if (dispatch.toolCalls > 0) {
                RunMicroChip(
                    text = "${dispatch.toolCalls} tool calls",
                    containerColor = colors.bgSunken,
                    contentColor = colors.fgMuted,
                    borderColor = colors.border,
                )
            }
            if (dispatch.abortedStale) {
                val staleVisual = resolveToneVisual(RunTone.WARNING, colors)
                RunMicroChip(
                    text = "Aborted Stale",
                    containerColor = staleVisual.container.compositeOver(colors.bgRaised),
                    contentColor = staleVisual.content,
                    borderColor = staleVisual.border,
                )
            }
            dispatch.artifactId?.takeIf { it.isNotBlank() }?.let { artId ->
                RunMicroChip(
                    text = "Artifact: $artId",
                    containerColor = colors.bgSunken,
                    contentColor = colors.fgMuted,
                    borderColor = colors.border,
                )
            }
            dispatch.verifyArtifactId?.takeIf { it.isNotBlank() }?.let { verifyId ->
                RunMicroChip(
                    text = "Verifies: $verifyId",
                    containerColor = colors.ionSoft.compositeOver(colors.bgRaised),
                    contentColor = colors.ionText,
                    borderColor = colors.ionLine,
                )
            }
        }
        if (dispatch.dependsOnArtifacts.isNotEmpty()) {
            Text(
                text = "Depends on: ${dispatch.dependsOnArtifacts.joinToString(", ")}",
                style = AncillaTextStyles.captionMono,
                color = colors.fgSubtle,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        // Executor routing metadata (when matched in run.executors)
        if (executor != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.bgSunken)
                    .border(1.dp, colors.border, RoundedCornerShape(10.dp))
                    .padding(horizontal = 12.dp, vertical = 9.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.Memory,
                    contentDescription = null,
                    tint = colors.brandText,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = buildString {
                        if (executor.providerId.isNotBlank()) append("Provider: ${executor.providerId} · ")
                        append("Locality: ${executor.locality}")
                        if (executor.hasVision) append(" · Vision")
                    },
                    style = AncillaTextStyles.captionMono,
                    color = colors.fgMuted,
                )
            }
        }

        // Wave goal
        if (context.waveGoal.isNotBlank()) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = "WAVE GOAL",
                    style = AncillaTextStyles.microLabel,
                    color = colors.fgSubtle,
                )
                Text(
                    text = context.waveGoal,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fgMuted,
                )
            }
        }

        // Full activity
        dispatch.activity?.takeIf { it.isNotBlank() }?.let { act ->
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = "LATEST ACTIVITY",
                    style = AncillaTextStyles.microLabel,
                    color = colors.fgSubtle,
                )
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.bgSunken)
                        .border(1.dp, colors.border, RoundedCornerShape(10.dp))
                        .padding(12.dp),
                ) {
                    Text(
                        text = act,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.fg,
                    )
                }
            }
        }

        // Full error
        dispatch.error?.takeIf { it.isNotBlank() }?.let { err ->
            val errVisual = resolveToneVisual(RunTone.NEGATIVE, colors)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = "ERROR DETAIL",
                    style = AncillaTextStyles.microLabel,
                    color = errVisual.content,
                )
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(errVisual.container.compositeOver(colors.bgRaised))
                        .border(1.dp, errVisual.border, RoundedCornerShape(10.dp))
                        .padding(12.dp),
                ) {
                    Text(
                        text = err,
                        style = MaterialTheme.typography.bodyMedium,
                        color = errVisual.content,
                    )
                }
            }
        }

        // Copy summary action
        val copyPayload = buildString {
            append("${dispatch.callsign} (${dispatch.displayLabel}) [$effectiveStatus]")
            dispatch.verdict?.let { append("\nVerdict: $it") }
            if (context.waveGoal.isNotBlank()) append("\nWave ${context.waveNumber} (${context.waveKind}): ${context.waveGoal}")
            dispatch.activity?.takeIf { it.isNotBlank() }?.let { append("\nActivity: $it") }
            dispatch.error?.takeIf { it.isNotBlank() }?.let { append("\nError: $it") }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(colors.brandSoft.compositeOver(colors.bgRaised))
                .border(1.dp, colors.brandLine, RoundedCornerShape(10.dp))
                .clickable(role = Role.Button) {
                    copyTextToClipboard(androidContext, "Dispatch Details", copyPayload)
                    copied = true
                }
                .padding(horizontal = 14.dp, vertical = 10.dp),
        ) {
            Icon(
                imageVector = Icons.Default.ContentCopy,
                contentDescription = null,
                tint = colors.brandText,
                modifier = Modifier.size(16.dp),
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = if (copied) "Copied dispatch details" else "Copy dispatch details",
                style = MaterialTheme.typography.labelLarge,
                color = colors.brandText,
            )
        }
    }
}

private fun copyTextToClipboard(context: Context, label: String, text: String) {
    val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    manager.setPrimaryClip(ClipData.newPlainText(label, text))
}

@Composable
private fun StatusChip(
    label: String,
    dotColor: Color,
    containerColor: Color,
    contentColor: Color,
    borderColor: Color,
) {
    Surface(
        color = containerColor,
        shape = RoundedCornerShape(AncillaRadii.chip),
        border = BorderStroke(1.dp, borderColor),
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
    borderColor: Color,
    leadingIcon: androidx.compose.ui.graphics.vector.ImageVector? = null,
) {
    Surface(
        color = containerColor,
        shape = RoundedCornerShape(AncillaRadii.chip),
        border = BorderStroke(1.dp, borderColor),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (leadingIcon != null) {
                Icon(
                    imageVector = leadingIcon,
                    contentDescription = null,
                    tint = contentColor,
                    modifier = Modifier.size(11.dp),
                )
            }
            Text(
                text = text,
                style = MaterialTheme.typography.labelSmall,
                color = contentColor,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

internal enum class RunFilter(val label: String) {
    ALL("All"),
    LIVE("Live"),
    COMPLETED("Completed"),
    FAILED("Failed"),
}

internal data class RunFilterCounts(
    val all: Int,
    val live: Int,
    val completed: Int,
    val failed: Int,
)

internal fun countRunsByFilter(runs: List<OrchestratorRunSummary>): RunFilterCounts {
    var live = 0
    var completed = 0
    var failed = 0
    for (r in runs) {
        when {
            r.isLive -> live++
            r.status.equals("completed", ignoreCase = true) -> completed++
            r.status.equals("failed", ignoreCase = true) ||
                r.status.equals("partial", ignoreCase = true) ||
                r.status.equals("cancelled", ignoreCase = true) -> failed++
        }
    }
    return RunFilterCounts(all = runs.size, live = live, completed = completed, failed = failed)
}

internal fun filterOrchestratorRuns(
    runs: List<OrchestratorRunSummary>,
    filter: RunFilter,
    query: String,
): List<OrchestratorRunSummary> {
    val q = query.trim().lowercase(Locale.US)
    return runs.filter { run ->
        val matchesFilter = when (filter) {
            RunFilter.ALL -> true
            RunFilter.LIVE -> run.isLive
            RunFilter.COMPLETED -> run.status.equals("completed", ignoreCase = true)
            RunFilter.FAILED -> run.status.equals("failed", ignoreCase = true) ||
                run.status.equals("partial", ignoreCase = true) ||
                run.status.equals("cancelled", ignoreCase = true)
        }
        if (!matchesFilter) return@filter false
        if (q.isEmpty()) return@filter true

        run.prompt.lowercase(Locale.US).contains(q) ||
            (run.sessionTitle?.lowercase(Locale.US)?.contains(q) == true) ||
            run.topologyName.lowercase(Locale.US).contains(q) ||
            run.lead.displayLabel.lowercase(Locale.US).contains(q) ||
            run.executors.any { ex ->
                ex.callsign.lowercase(Locale.US).contains(q) ||
                    ex.displayLabel.lowercase(Locale.US).contains(q) ||
                    ex.mode.lowercase(Locale.US).contains(q)
            } ||
            run.waves.any { w ->
                w.dispatches.any { d ->
                    d.callsign.lowercase(Locale.US).contains(q) ||
                        d.displayLabel.lowercase(Locale.US).contains(q) ||
                        (d.activity?.lowercase(Locale.US)?.contains(q) == true)
                }
            }
    }
}

internal data class RunHistorySplit(
    val primaryRuns: List<OrchestratorRunSummary>,
    val earlierRuns: List<OrchestratorRunSummary>,
    val earlierSummary: String,
)

internal fun splitEarlierRuns(runs: List<OrchestratorRunSummary>): RunHistorySplit {
    if (runs.size <= 1) {
        return RunHistorySplit(primaryRuns = runs, earlierRuns = emptyList(), earlierSummary = "")
    }
    val liveRuns = runs.filter { it.isLive }
    val nonLive = runs.filter { !it.isLive }
    val (primary, earlier) = if (liveRuns.isNotEmpty()) {
        liveRuns to nonLive
    } else {
        listOf(runs.first()) to runs.drop(1)
    }
    if (earlier.isEmpty()) {
        return RunHistorySplit(primaryRuns = primary, earlierRuns = emptyList(), earlierSummary = "")
    }
    val doneCount = earlier.count { it.status.equals("completed", ignoreCase = true) }
    val failCount = earlier.count { it.status.equals("failed", ignoreCase = true) }
    val otherCount = earlier.size - doneCount - failCount
    val parts = buildList {
        if (doneCount > 0) add("$doneCount done")
        if (failCount > 0) add("$failCount failed")
        if (otherCount > 0) add("$otherCount stopped")
    }
    return RunHistorySplit(
        primaryRuns = primary,
        earlierRuns = earlier,
        earlierSummary = parts.joinToString(" · "),
    )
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
        if (harbor != null && harbor.tamperedPaths.isNotEmpty()) return "Tampered"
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

    fun formatDispatchTitle(callsign: String, displayLabel: String): String {
        val cs = callsign.trim()
        val lbl = displayLabel.trim()
        return when {
            cs.isNotEmpty() && lbl.isNotEmpty() && !cs.equals(lbl, ignoreCase = true) -> "$cs · $lbl"
            lbl.isNotEmpty() -> lbl
            cs.isNotEmpty() -> cs
            else -> "Specialist"
        }
    }

    fun executorStateLabel(
        dispatch: OrchestratorDispatchSummary?,
        hasDispatches: Boolean,
        isRunLive: Boolean,
    ): String {
        if (!hasDispatches) return "armed"
        if (dispatch == null) return if (isRunLive) "standby" else "unscheduled"
        return when (dispatch.status.trim().lowercase(Locale.US)) {
            "running" -> "firing"
            "queued" -> "queued"
            "completed" -> "done"
            "failed" -> "failed"
            "timed_out" -> "timed out"
            "cancelled" -> "stopped"
            else -> dispatch.status.trim().lowercase(Locale.US)
        }
    }

    fun participationBadgeText(run: OrchestratorRunSummary): String {
        val total = run.executors.size
        if (total == 0) return "0 agents"
        val hasDispatches = run.waves.any { it.dispatches.isNotEmpty() }
        if (!hasDispatches) return "$total/$total armed"
        val dispatched = HashSet<String>()
        for (w in run.waves) {
            for (d in w.dispatches) {
                val cs = d.callsign.trim().lowercase(Locale.US)
                if (cs.isNotEmpty()) dispatched.add(cs)
            }
        }
        val active = run.executors.count { ex ->
            val cs = ex.callsign.trim().lowercase(Locale.US)
            cs.isNotEmpty() && dispatched.contains(cs)
        }
        val standby = (total - active).coerceAtLeast(0)
        return if (standby == 0) {
            "$active/$total agents"
        } else {
            "$active/$total active · $standby standby"
        }
    }

    fun orderDispatchesByRoster(
        dispatches: List<OrchestratorDispatchSummary>,
        executors: List<OrchestratorExecutorSummary>,
    ): List<OrchestratorDispatchSummary> {
        if (dispatches.size <= 1 || executors.isEmpty()) return dispatches
        val rankByCallsign = LinkedHashMap<String, Int>(executors.size)
        executors.forEachIndexed { idx, ex ->
            val cs = ex.callsign.trim().lowercase(Locale.US)
            if (cs.isNotEmpty() && !rankByCallsign.containsKey(cs)) {
                rankByCallsign[cs] = idx
            }
        }
        return dispatches
            .withIndex()
            .sortedWith(
                compareBy<IndexedValue<OrchestratorDispatchSummary>>(
                    { rankByCallsign[it.value.callsign.trim().lowercase(Locale.US)] ?: executors.size },
                    { it.index },
                ),
            )
            .map { it.value }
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

internal data class RunTokenPair(
    val container: Color,
    val content: Color,
    val border: Color,
    val indicator: Color,
)

private fun RunTokenPair.containerLabel(status: String): String = when (status.lowercase(Locale.US)) {
    "running" -> "LIVE"
    "queued" -> "QUEUED"
    "completed" -> "DONE"
    "partial" -> "PARTIAL"
    "interrupted" -> "PAUSED"
    "failed" -> "FAILED"
    "cancelled" -> "STOPPED"
    else -> status.uppercase(Locale.US)
}

internal fun resolveRunStatusVisual(
    status: String,
    colors: AncillaExtendedColors,
): RunTokenPair = when (status.lowercase(Locale.US)) {
    "running" -> RunTokenPair(
        container = colors.cyberSoft,
        content = colors.cyberText,
        border = colors.cyberLine,
        indicator = colors.cyber,
    )
    "queued", "partial", "interrupted" -> RunTokenPair(
        container = colors.warnSoft,
        content = colors.warnText,
        border = colors.warnLine,
        indicator = colors.warn,
    )
    "completed" -> RunTokenPair(
        container = colors.okSoft,
        content = colors.okText,
        border = colors.ok.copy(alpha = 0.38f),
        indicator = colors.ok,
    )
    "failed", "timed_out" -> RunTokenPair(
        container = colors.dangerSoft,
        content = colors.dangerText,
        border = colors.danger.copy(alpha = 0.42f),
        indicator = colors.danger,
    )
    else -> RunTokenPair(
        container = colors.bgSunken,
        content = colors.fgMuted,
        border = colors.border,
        indicator = colors.fgSubtle,
    )
}

internal fun resolveToneVisual(
    tone: RunTone,
    colors: AncillaExtendedColors,
): RunTokenPair = when (tone) {
    RunTone.POSITIVE -> RunTokenPair(
        container = colors.okSoft,
        content = colors.okText,
        border = colors.ok.copy(alpha = 0.38f),
        indicator = colors.ok,
    )
    RunTone.WARNING -> RunTokenPair(
        container = colors.warnSoft,
        content = colors.warnText,
        border = colors.warnLine,
        indicator = colors.warn,
    )
    RunTone.NEGATIVE -> RunTokenPair(
        container = colors.dangerSoft,
        content = colors.dangerText,
        border = colors.danger.copy(alpha = 0.42f),
        indicator = colors.danger,
    )
    RunTone.NEUTRAL -> RunTokenPair(
        container = colors.bgSunken,
        content = colors.fgMuted,
        border = colors.border,
        indicator = colors.fgSubtle,
    )
}

internal fun resolveExecutionModeVisual(
    mode: String,
    colors: AncillaExtendedColors,
): RunTokenPair = when (mode.lowercase(Locale.US)) {
    "workspace-write" -> RunTokenPair(
        container = colors.brandSoft,
        content = colors.brandText,
        border = colors.brandLine,
        indicator = colors.brand,
    )
    "read-only" -> RunTokenPair(
        container = colors.cyberSoft,
        content = colors.cyberText,
        border = colors.cyberLine,
        indicator = colors.cyber,
    )
    "pure-inference" -> RunTokenPair(
        container = colors.ionSoft,
        content = colors.ionText,
        border = colors.ionLine,
        indicator = colors.ion,
    )
    "visual" -> RunTokenPair(
        container = colors.warnSoft,
        content = colors.warnText,
        border = colors.warnLine,
        indicator = colors.warn,
    )
    else -> RunTokenPair(
        container = colors.cyberSoft,
        content = colors.cyberText,
        border = colors.cyberLine,
        indicator = colors.cyber,
    )
}

internal fun resolveTxnBadgeVisual(
    txnMode: String?,
    colors: AncillaExtendedColors,
): RunTokenPair? = when (txnMode?.lowercase(Locale.US)) {
    "degraded-in-place" -> RunTokenPair(
        container = colors.warnSoft,
        content = colors.warnText,
        border = colors.warnLine,
        indicator = colors.warn,
    )
    "git-worktree", "worktree", "nongit-shadow" -> RunTokenPair(
        container = colors.bgSunken,
        content = colors.fgMuted,
        border = colors.border,
        indicator = colors.brand,
    )
    else -> null
}

internal fun resolveRunProgressColors(
    isFailed: Boolean,
    colors: AncillaExtendedColors,
): Pair<Color, Color> = if (isFailed) {
    colors.danger to colors.warn
} else {
    colors.brand to colors.cyber
}

internal fun shortMode(mode: String): String = when (mode.lowercase(Locale.US)) {
    "workspace-write" -> "Write"
    "read-only" -> "Read"
    "pure-inference" -> "Pure"
    "visual" -> "Visual"
    else -> mode
}

internal fun humanPhase(phase: String): String =
    phase.replace('-', ' ').replace('_', ' ').replaceFirstChar { it.uppercaseChar() }

internal fun humanStatus(status: String): String = when (status.lowercase(Locale.US)) {
    "completed" -> "Completed"
    "failed" -> "Failed"
    "partial" -> "Partial"
    "interrupted" -> "Interrupted"
    "cancelled" -> "Stopped"
    else -> status.replaceFirstChar { it.uppercaseChar() }
}

internal fun formatCompactTokens(tokens: Long): String = when {
    tokens >= 1_000_000L -> String.format(Locale.US, "%.1fM tok", tokens / 1_000_000.0)
    tokens >= 1_000L -> String.format(Locale.US, "%.1fk tok", tokens / 1_000.0)
    else -> "$tokens tok"
}
