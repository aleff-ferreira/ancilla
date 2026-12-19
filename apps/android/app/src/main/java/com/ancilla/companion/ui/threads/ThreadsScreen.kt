package com.ancilla.companion.ui.threads

import android.content.res.Configuration
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Link
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewFontScale
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.model.LocalRuntimeStatusView
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.ResidentInstanceView
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.AncillaHaloMark
import com.ancilla.companion.ui.components.AncillaOrbToneMode
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.components.ancillaCardSurface
import com.ancilla.companion.ui.components.ancillaOrbitBorder
import com.ancilla.companion.ui.components.ancillaSunkenSurface
import com.ancilla.companion.ui.components.rememberAncillaReducedMotion
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaColors

internal data class SessionStatusStyle(
    val label: String,
    val isRunning: Boolean,
    val dotColor: Color,
    val textColor: Color,
)

internal fun resolveSessionStatusStyle(
    status: String,
    colors: AncillaExtendedColors,
): SessionStatusStyle {
    val isRunning = status.equals("running", ignoreCase = true)
    val label = status.ifBlank { "idle" }.replaceFirstChar { it.uppercaseChar() }
    return if (isRunning) {
        SessionStatusStyle(
            label = label,
            isRunning = true,
            dotColor = colors.cyber,
            textColor = colors.cyberText,
        )
    } else {
        SessionStatusStyle(
            label = label,
            isRunning = false,
            dotColor = colors.fgSubtle,
            textColor = colors.fgMuted,
        )
    }
}

internal data class OrchestratorBadgeStyle(
    val text: String,
    val isLive: Boolean,
    val containerColor: Color,
    val borderColor: Color,
    val contentColor: Color,
)

internal fun formatOrchestratorBadgeText(run: OrchestratorRunSummary): String {
    val convPct = run.convergence?.let { " · ${it.scorePercent()}%" }.orEmpty()
    val stateLabel = if (run.isLive) {
        "LIVE W${run.wave}/${run.maxWaves}"
    } else {
        run.status.ifBlank { "completed" }.replaceFirstChar { it.uppercaseChar() }
    }
    return "Orchestrator · $stateLabel$convPct"
}

internal fun resolveOrchestratorBadgeStyle(
    run: OrchestratorRunSummary,
    colors: AncillaExtendedColors,
): OrchestratorBadgeStyle {
    val text = formatOrchestratorBadgeText(run)
    val isFailed = run.status.equals("failed", ignoreCase = true) ||
        run.status.equals("error", ignoreCase = true)
    return when {
        run.isLive -> OrchestratorBadgeStyle(
            text = text,
            isLive = true,
            containerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
            borderColor = colors.cyberLine,
            contentColor = colors.cyberText,
        )
        isFailed -> OrchestratorBadgeStyle(
            text = text,
            isLive = false,
            containerColor = colors.dangerSoft.compositeOver(colors.bgRaised),
            borderColor = colors.danger.copy(alpha = 0.42f),
            contentColor = colors.dangerText,
        )
        else -> OrchestratorBadgeStyle(
            text = text,
            isLive = false,
            containerColor = colors.okSoft.compositeOver(colors.bgRaised),
            borderColor = colors.ok.copy(alpha = 0.42f),
            contentColor = colors.okText,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ThreadsScreen(
    state: CompanionUiState,
    onSelectConversation: (String) -> Unit,
    onNewConversation: () -> Unit,
    onSelectSession: (String) -> Unit,
    onOpenRunMonitor: () -> Unit = {},
    onLoadModel: ((String) -> Unit)? = null,
    onUnloadModel: ((String?) -> Unit)? = null,
) {
    val haptics = LocalHapticFeedback.current
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .ancillaCanvasGlow(isDark = colors.isDark, colors = colors)
            .padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item(key = "threads_header") {
            FlowRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 2.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.widthIn(min = 140.dp)) {
                    Text(
                        text = "Conversations",
                        style = MaterialTheme.typography.headlineSmall,
                        color = colors.fg,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "${state.conversations.size} synced threads",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                }
                Button(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                        onNewConversation()
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.brand,
                        contentColor = colors.brandFg,
                    ),
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Add,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = "New Thread",
                        maxLines = 2,
                        textAlign = TextAlign.Center,
                    )
                }
            }
        }

        val localRuntime = state.localRuntime
        val peerMachinesWithResidents = state.fleet?.machines.orEmpty().filter { m ->
            !m.isSelf && (m.residentInstances.isNotEmpty() || m.modelServers.any { it.residentInstances.isNotEmpty() })
        }
        if (localRuntime != null || peerMachinesWithResidents.isNotEmpty() || !state.activeDesktopModel.isNullOrBlank()) {
            item(key = "threads_runtime_readiness") {
                ThreadsRuntimeReadinessCard(
                    localRuntime = localRuntime,
                    localRuntimeBusy = state.localRuntimeBusy,
                    activeDesktopModel = state.activeDesktopModel,
                    peerMachines = peerMachinesWithResidents,
                    colors = colors,
                    onLoadModel = onLoadModel,
                    onUnloadModel = onUnloadModel,
                )
            }
        }

        if (state.conversations.isEmpty()) {
            item(key = "threads_empty") {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .ancillaCardSurface(
                            cornerRadius = AncillaRadii.runCard,
                            containerColor = colors.bgRaised,
                            borderColor = colors.border,
                            colors = colors,
                        ),
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Filled.Chat,
                                contentDescription = null,
                                tint = colors.brand,
                                modifier = Modifier.size(20.dp),
                            )
                            Text(
                                text = "No conversations yet",
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.fg,
                            )
                        }
                        Text(
                            text = "Start speaking on the Voice tab or tap New Thread—conversations stay in sync across mobile and desktop.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.fgMuted,
                        )
                    }
                }
            }
        }

        items(state.conversations, key = { "conv-${it.id}" }) { conv ->
            val selected = conv.id == state.activeConversationId
            val displayTitle = AncillaFormatters.humanConversationTitle(conv.id, conv.title)
            val relativeTime = AncillaFormatters.formatRelativeTime(conv.updatedAt)
            val cardContainer = if (selected) colors.brandSoft.compositeOver(colors.bgRaised) else colors.bgRaised
            val cardBorder = if (selected) colors.brandLine else colors.border

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .ancillaCardSurface(
                        cornerRadius = AncillaRadii.runCard,
                        containerColor = cardContainer,
                        borderColor = cardBorder,
                        colors = colors,
                    )
                    .clickable {
                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        onSelectConversation(conv.id)
                    },
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.Top,
                    ) {
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (selected) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(colors.brand),
                                )
                            }
                            Text(
                                text = displayTitle,
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.fg,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (relativeTime.isNotEmpty()) {
                            Text(
                                text = relativeTime,
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.fgMuted,
                                maxLines = 1,
                            )
                        }
                    }

                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        ThreadPill(
                            text = if (conv.turns == 1) "1 turn" else "${conv.turns} turns",
                            containerColor = if (selected) {
                                colors.brandSoft.compositeOver(colors.bgRaised)
                            } else {
                                colors.bgSunken
                            },
                            contentColor = if (selected) colors.brandText else colors.fgMuted,
                            borderColor = if (selected) colors.brandLine else colors.border,
                        )
                        if (conv.museSession != null) {
                            Surface(
                                color = colors.cyberSoft.compositeOver(colors.bgRaised),
                                shape = RoundedCornerShape(AncillaRadii.chip),
                                border = BorderStroke(1.dp, colors.cyberLine),
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Default.Link,
                                        contentDescription = null,
                                        tint = colors.cyberText,
                                        modifier = Modifier.size(12.dp),
                                    )
                                    Text(
                                        text = "Linked to Desktop",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.cyberText,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                        conv.project?.takeIf { it.isNotBlank() }?.let { proj ->
                            ThreadPill(
                                text = proj,
                                containerColor = colors.ionSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.ionText,
                                borderColor = colors.ionLine,
                            )
                        }
                    }
                }
            }
        }

        item(key = "sessions_header") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.Computer,
                    contentDescription = null,
                    tint = colors.cyber,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = "Desktop Sessions",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.fg,
                )
            }
        }

        if (state.sessions.isEmpty()) {
            item(key = "sessions_empty") {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .ancillaCardSurface(
                            cornerRadius = AncillaRadii.runCard,
                            containerColor = colors.bgRaised,
                            borderColor = colors.border,
                            colors = colors,
                        ),
                ) {
                    Text(
                        text = "No desktop sessions synced yet. Active desktop workspace sessions appear here when connected.",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                        modifier = Modifier.padding(14.dp),
                    )
                }
            }
        }

        items(state.sessions, key = { "sess-${it.id}" }) { sess ->
            val selected = sess.id == state.selectedSessionId
            val statusStyle = resolveSessionStatusStyle(sess.resolvedStatus(), colors)
            val linkedRun = state.orchestratorRuns.firstOrNull { it.sessionId == sess.id }
            val isLiveOrchestrator = linkedRun?.isLive == true
            val cardContainer = if (selected) colors.cyberSoft.compositeOver(colors.bgRaised) else colors.bgRaised
            val cardBorder = if (selected) colors.cyberLine else colors.border

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .ancillaOrbitBorder(
                        active = isLiveOrchestrator,
                        cornerRadius = AncillaRadii.runCard,
                        durationMillis = AncillaMotion.DurOrbitOrchestratorMs,
                        colors = colors,
                    )
                    .ancillaCardSurface(
                        cornerRadius = AncillaRadii.runCard,
                        containerColor = cardContainer,
                        borderColor = if (isLiveOrchestrator) Color.Transparent else cardBorder,
                        colors = colors,
                    )
                    .let { if (reducedMotion) it else it.animateContentSize(AncillaMotion.SpatialGentleSize) }
                    .clickable {
                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        onSelectSession(sess.id)
                    },
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = sess.title.ifBlank { "Session ${sess.resolvedId().take(8)}" },
                            style = MaterialTheme.typography.titleSmall,
                            color = colors.fg,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .widthIn(min = 120.dp)
                                .padding(end = 8.dp),
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            if (statusStyle.isRunning) {
                                AncillaHaloMark(
                                    size = 15.dp,
                                    animated = true,
                                    toneMode = AncillaOrbToneMode.CYBER,
                                )
                            } else {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(statusStyle.dotColor),
                                )
                            }
                            Text(
                                text = statusStyle.label,
                                style = MaterialTheme.typography.labelSmall,
                                color = statusStyle.textColor,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }

                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = sess.providerId ?: "default",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgMuted,
                        )
                        Text(
                            text = "·",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgSubtle,
                        )
                        Text(
                            text = "seq ${sess.lastSeq}",
                            style = AncillaTextStyles.numericMono,
                            color = colors.fgMuted,
                        )
                    }

                    if (linkedRun != null) {
                        val badgeStyle = resolveOrchestratorBadgeStyle(linkedRun, colors)
                        // >= 48dp clickable height floor around sleek visual badge
                        Box(
                            contentAlignment = Alignment.CenterStart,
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(AncillaRadii.chip))
                                .semantics { contentDescription = badgeStyle.text }
                                .clickable(role = Role.Button) {
                                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                    onOpenRunMonitor()
                                },
                        ) {
                            Surface(
                                color = badgeStyle.containerColor,
                                shape = RoundedCornerShape(AncillaRadii.chip),
                                border = BorderStroke(1.dp, badgeStyle.borderColor),
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    if (badgeStyle.isLive) {
                                        AncillaHaloMark(
                                            size = 15.dp,
                                            animated = true,
                                            toneMode = AncillaOrbToneMode.CYBER,
                                        )
                                    } else {
                                        Icon(
                                            imageVector = Icons.Default.Hub,
                                            contentDescription = null,
                                            tint = badgeStyle.contentColor,
                                            modifier = Modifier.size(14.dp),
                                        )
                                    }
                                    Text(
                                        text = badgeStyle.text,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = badgeStyle.contentColor,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }

                    AnimatedVisibility(
                        visible = selected && state.selectedSessionEvents.isNotEmpty(),
                        enter = if (reducedMotion) {
                            EnterTransition.None
                        } else {
                            fadeIn(tween(AncillaMotion.DurDisclosureMs)) +
                                expandVertically(AncillaMotion.SpatialGentleSize)
                        },
                        exit = if (reducedMotion) {
                            ExitTransition.None
                        } else {
                            fadeOut(tween(AncillaMotion.DurMicroMs)) +
                                shrinkVertically(AncillaMotion.SpatialGentleSize)
                        },
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 6.dp)
                                .ancillaSunkenSurface(
                                    cornerRadius = AncillaRadii.chip,
                                    colors = colors,
                                ),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = "Recent Activity",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.brandText,
                                )
                                for (ev in state.selectedSessionEvents.takeLast(6)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = "#${ev.seq}",
                                            style = AncillaTextStyles.numericMono,
                                            color = colors.fgSubtle,
                                        )
                                        Text(
                                            text = ev.method,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.fg,
                                            maxLines = 1,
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
    }
}

@Composable
private fun ThreadPill(
    text: String,
    containerColor: Color,
    contentColor: Color,
    borderColor: Color? = null,
) {
    Surface(
        color = containerColor,
        shape = RoundedCornerShape(AncillaRadii.chip),
        border = borderColor?.let { BorderStroke(1.dp, it) },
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

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ThreadsRuntimeReadinessCard(
    localRuntime: LocalRuntimeStatusView?,
    localRuntimeBusy: Boolean,
    activeDesktopModel: String?,
    peerMachines: List<com.ancilla.companion.core.model.FleetMachineView>,
    colors: AncillaExtendedColors,
    onLoadModel: ((String) -> Unit)?,
    onUnloadModel: ((String?) -> Unit)?,
) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaCardSurface(
                cornerRadius = AncillaRadii.runCard,
                containerColor = colors.bgRaised,
                borderColor = colors.border,
                colors = colors,
            ),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Model Readiness",
                    style = MaterialTheme.typography.titleSmall,
                    color = colors.fg,
                )
                activeDesktopModel?.takeIf { it.isNotBlank() }?.let { active ->
                    ThreadPill(
                        text = active,
                        containerColor = colors.brandSoft.compositeOver(colors.bgRaised),
                        contentColor = colors.brandText,
                        borderColor = colors.brandLine,
                    )
                }
            }
            val instances = localRuntime?.instances.orEmpty()
            if (instances.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (inst in instances) {
                        val vram = if (inst.estimatedVramMiB >= 1024) {
                            String.format(java.util.Locale.US, "%.1f GB", inst.estimatedVramMiB / 1024.0)
                        } else if (inst.estimatedVramMiB > 0) {
                            "${inst.estimatedVramMiB} MiB"
                        } else {
                            ""
                        }
                        val stateWord = when {
                            inst.status == "starting" -> "Loading"
                            inst.activeRequests > 0 -> "Busy (${inst.activeRequests})"
                            else -> "Loaded"
                        }
                        val gpuLabel = if (inst.gpuIds.isNotEmpty()) " · GPU ${inst.gpuIds.joinToString(",")}" else ""
                        val vramLabel = if (vram.isNotEmpty()) " · $vram" else ""
                        ThreadPill(
                            text = "$stateWord: ${inst.modelId}$gpuLabel$vramLabel",
                            containerColor = if (inst.status == "starting") {
                                colors.warnSoft.compositeOver(colors.bgRaised)
                            } else {
                                colors.okSoft.compositeOver(colors.bgRaised)
                            },
                            contentColor = if (inst.status == "starting") colors.warnText else colors.okText,
                            borderColor = (if (inst.status == "starting") colors.warn else colors.ok).copy(alpha = 0.35f),
                        )
                        if (onUnloadModel != null) {
                            OutlinedButton(
                                onClick = { onUnloadModel(inst.modelId) },
                                enabled = !localRuntimeBusy,
                                border = BorderStroke(1.dp, colors.border),
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                modifier = Modifier.heightIn(min = 32.dp),
                            ) {
                                Text("Unload", style = MaterialTheme.typography.labelSmall, color = colors.fg)
                            }
                        }
                    }
                }
            } else if (localRuntime != null) {
                Text(
                    text = "No local models resident (cold models auto-load on demand).",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fgMuted,
                )
            }
            if ((localRuntime?.queueDepth ?: 0) > 0) {
                ThreadPill(
                    text = "${localRuntime?.queueDepth} queued",
                    containerColor = colors.warnSoft.compositeOver(colors.bgRaised),
                    contentColor = colors.warnText,
                    borderColor = colors.warn.copy(alpha = 0.35f),
                )
            }
            val coldModels = localRuntime?.models.orEmpty().filter { m ->
                instances.none { it.modelId == m.id || it.canonicalId == m.canonicalId || m.id in it.aliases }
            }
            if (coldModels.isNotEmpty() && onLoadModel != null) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (m in coldModels.take(4)) {
                        OutlinedButton(
                            onClick = { onLoadModel(m.id) },
                            enabled = !localRuntimeBusy,
                            border = BorderStroke(1.dp, colors.border),
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                            modifier = Modifier.heightIn(min = 32.dp),
                        ) {
                            Text(
                                text = "Load ${m.displayName.ifBlank { m.id }}",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.brandText,
                            )
                        }
                    }
                }
            }
            for (peer in peerMachines) {
                val peerInstances = (peer.residentInstances + peer.modelServers.flatMap { it.residentInstances })
                    .distinctBy { "${it.modelId}:${it.gpuIds.joinToString(",")}" }
                if (peerInstances.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        for (inst in peerInstances.take(4)) {
                            val gpu = if (inst.gpuIds.isNotEmpty()) " GPU ${inst.gpuIds.joinToString(",")}" else ""
                            ThreadPill(
                                text = "Peer ${peer.hostname}: ${inst.modelId}$gpu",
                                containerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.cyberText,
                                borderColor = colors.cyberLine,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun ThreadsScreenPopulatedPreview() {
    AncillaTheme(darkTheme = true) {
        ThreadsScreen(
            state = PreviewFixtures.threadsPopulatedState,
            onSelectConversation = {},
            onNewConversation = {},
            onSelectSession = {},
        )
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun ThreadsScreenPopulatedLightPreview() {
    AncillaTheme(darkTheme = false) {
        ThreadsScreen(
            state = PreviewFixtures.threadsPopulatedState,
            onSelectConversation = {},
            onNewConversation = {},
            onSelectSession = {},
        )
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun ThreadsScreenEmptyPreview() {
    AncillaTheme(darkTheme = true) {
        ThreadsScreen(
            state = PreviewFixtures.pairedVoiceEmptyState,
            onSelectConversation = {},
            onNewConversation = {},
            onSelectSession = {},
        )
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@PreviewFontScale
@Composable
private fun ThreadsScreenFontScalePreview() {
    AncillaTheme(darkTheme = true) {
        ThreadsScreen(
            state = PreviewFixtures.threadsPopulatedState,
            onSelectConversation = {},
            onNewConversation = {},
            onSelectSession = {},
        )
    }
}
