package com.ancilla.companion.ui.settings

import android.content.Intent
import android.os.Build
import android.provider.Settings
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
import androidx.compose.foundation.border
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CloudDone
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Psychology
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Speed
import androidx.compose.material.icons.filled.WarningAmber
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.ancilla.companion.BuildConfig
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.models.ModelCategory
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.RollingDigits
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.components.ancillaCardSurface
import com.ancilla.companion.ui.components.ancillaSunkenSurface
import com.ancilla.companion.ui.components.rememberAncillaReducedMotion
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.LocalAncillaColors
import kotlin.math.roundToInt

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(
    state: CompanionUiState,
    onReconnectSync: () -> Unit,
    onPreviewContext: (String) -> Unit,
    onClearPreview: () -> Unit,
    onDownloadRecommendedModels: () -> Unit,
    onDownloadModel: (ModelArtifactSpec) -> Unit,
    onCancelDownload: (String) -> Unit,
    onDeleteModel: (ModelArtifactSpec) -> Unit,
    onSelectLlm: (String) -> Unit,
    onSelectAsr: (String) -> Unit,
    onUnpair: () -> Unit,
    onRefreshProviders: () -> Unit = {},
    onRefreshFleet: () -> Unit = {},
    onToggleAutoReconnect: (Boolean) -> Unit = {},
    onLoadModel: ((String) -> Unit)? = null,
    onUnloadModel: ((String?) -> Unit)? = null,
) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()
    val inspection = LocalInspectionMode.current
    val fontScale = LocalConfiguration.current.fontScale
    val compactFontLayout = fontScale >= 1.35f

    var showTechnicalDetails by remember { mutableStateOf(false) }
    var showUnpairConfirm by remember { mutableStateOf(false) }
    var pendingDeleteModel by remember { mutableStateOf<ModelArtifactSpec?>(null) }
    var pendingDownloadChoice by remember { mutableStateOf<ModelArtifactSpec?>(null) }

    if (showUnpairConfirm) {
        AlertDialog(
            onDismissRequest = { showUnpairConfirm = false },
            containerColor = colors.bgRaised,
            titleContentColor = colors.fg,
            textContentColor = colors.fgMuted,
            title = { Text("Unpair this device?") },
            text = {
                Text(
                    "This removes your stored desktop credentials and clears locally cached continuity threads, memories, and goals on this device.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.fgMuted,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.Reject)
                        showUnpairConfirm = false
                        onUnpair()
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.danger,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) {
                    Text("Unpair & Clear")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { showUnpairConfirm = false },
                    colors = ButtonDefaults.textButtonColors(contentColor = colors.fgMuted),
                ) {
                    Text("Cancel")
                }
            },
        )
    }

    pendingDeleteModel?.let { spec ->
        AlertDialog(
            onDismissRequest = { pendingDeleteModel = null },
            containerColor = colors.bgRaised,
            titleContentColor = colors.fg,
            textContentColor = colors.fgMuted,
            title = { Text("Delete ${spec.label}?") },
            text = {
                Text(
                    "Frees ${AncillaFormatters.formatBytes(spec.totalBytes)} of storage. You can re-download it anytime.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.fgMuted,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.Reject)
                        pendingDeleteModel = null
                        onDeleteModel(spec)
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.danger,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) {
                    Text("Delete")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { pendingDeleteModel = null },
                    colors = ButtonDefaults.textButtonColors(contentColor = colors.fgMuted),
                ) {
                    Text("Cancel")
                }
            },
        )
    }

    pendingDownloadChoice?.let { spec ->
        AlertDialog(
            onDismissRequest = { pendingDownloadChoice = null },
            containerColor = colors.bgRaised,
            titleContentColor = colors.fg,
            textContentColor = colors.fgMuted,
            title = { Text("Download ${spec.label}?") },
            text = {
                Text(
                    "${spec.description}\n\nSize: ${AncillaFormatters.formatBytes(spec.totalBytes)} · Min RAM: ${spec.minRamMb} MB",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.fgMuted,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                        pendingDownloadChoice = null
                        onDownloadModel(spec)
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.brand,
                        contentColor = colors.brandFg,
                    ),
                ) {
                    Text("Download")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { pendingDownloadChoice = null },
                    colors = ButtonDefaults.textButtonColors(contentColor = colors.fgMuted),
                ) {
                    Text("Cancel")
                }
            },
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .ancillaCanvasGlow(isDark = colors.isDark, colors = colors)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // 1. Offline Readiness Hero & Model Manager (first for instant access from Model Manager button)
        val summary = state.modelSummary
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .ancillaCardSurface(
                    cornerRadius = AncillaRadii.runCard,
                    containerColor = colors.bgRaised,
                    borderColor = if (summary.isVoicePipelineReady) {
                        colors.ok.copy(alpha = 0.45f)
                    } else {
                        colors.warnLine
                    },
                    colors = colors,
                ),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SettingsSectionEyebrow(title = "Offline Voice & Model Manager", colors = colors)

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = if (summary.isVoicePipelineReady) {
                            Icons.Default.CheckCircle
                        } else {
                            Icons.Default.WarningAmber
                        },
                        contentDescription = null,
                        tint = if (summary.isVoicePipelineReady) colors.okText else colors.warnText,
                        modifier = Modifier.size(22.dp),
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = if (summary.isVoicePipelineReady) {
                                "Offline Voice Ready"
                            } else {
                                "Offline Setup Needed"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.fg,
                        )
                        Text(
                            text = if (summary.isVoicePipelineReady) {
                                "VAD + Streaming ASR + Neural TTS + On-Device LLM"
                            } else {
                                "Download the default pack to speak without internet."
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgMuted,
                        )
                    }
                }

                // Storage usage bar (FlowRow prevents label collision at 200% font scale)
                val totalSpace = (summary.usedBytes + summary.freeBytes).coerceAtLeast(1L)
                val usedRatio = (summary.usedBytes.toFloat() / totalSpace.toFloat()).coerceIn(0f, 1f)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = "Models:",
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.fg,
                            )
                            RollingDigits(
                                value = AncillaFormatters.formatBytes(summary.usedBytes),
                                style = AncillaTextStyles.numericMono,
                                color = colors.brandText,
                            )
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = "Free:",
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.fgMuted,
                            )
                            RollingDigits(
                                value = AncillaFormatters.formatBytes(summary.freeBytes),
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgMuted,
                            )
                        }
                    }
                    LinearProgressIndicator(
                        progress = { usedRatio.coerceAtLeast(0.03f) },
                        color = colors.brand,
                        trackColor = colors.bgSunken,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(RoundedCornerShape(50)),
                    )
                }

                if (!summary.isVoicePipelineReady) {
                    val defaultPackSize = remember {
                        AncillaFormatters.formatBytes(ModelManifest.RECOMMENDED_PACK.sumOf { it.totalBytes })
                    }
                    Button(
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                            onDownloadRecommendedModels()
                        },
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.brand,
                            contentColor = colors.brandFg,
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Default.Download,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = "Download Default Offline Pack ($defaultPackSize)",
                            maxLines = 2,
                            textAlign = TextAlign.Center,
                        )
                    }
                }

                HorizontalDivider(color = colors.border)

                Text(
                    text = "Active On-Device AI",
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.fg,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (llm in ModelManifest.ALL.filter { it.category == ModelCategory.LLM }) {
                        val isInstalled = llm.id in summary.installedIds
                        val isSelected = summary.activeLlmId == llm.id
                        FilterChip(
                            selected = isSelected,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                if (isInstalled) {
                                    onSelectLlm(llm.id)
                                } else {
                                    pendingDownloadChoice = llm
                                }
                            },
                            label = {
                                Text(
                                    text = llm.label.substringBefore(" (") + if (isInstalled) "" else " · Get",
                                    maxLines = 2,
                                )
                            },
                            leadingIcon = if (!isInstalled) {
                                {
                                    Icon(
                                        imageVector = Icons.Default.Download,
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            } else {
                                null
                            },
                            colors = FilterChipDefaults.filterChipColors(
                                containerColor = colors.bgSunken,
                                labelColor = colors.fg,
                                iconColor = colors.fgMuted,
                                selectedContainerColor = colors.brandSoft.compositeOver(colors.bgRaised),
                                selectedLabelColor = colors.brandText,
                                selectedLeadingIconColor = colors.brandText,
                            ),
                            border = FilterChipDefaults.filterChipBorder(
                                enabled = true,
                                selected = isSelected,
                                borderColor = colors.border,
                                selectedBorderColor = colors.brandLine,
                            ),
                            modifier = Modifier.heightIn(min = 48.dp),
                        )
                    }
                }

                Text(
                    text = "Active Speech-to-Text (ASR)",
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.fg,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (asr in ModelManifest.ALL.filter { it.category == ModelCategory.ASR }) {
                        val isInstalled = asr.id in summary.installedIds
                        val isSelected = summary.activeAsrId == asr.id
                        FilterChip(
                            selected = isSelected,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                if (isInstalled) {
                                    onSelectAsr(asr.id)
                                } else {
                                    pendingDownloadChoice = asr
                                }
                            },
                            label = {
                                Text(
                                    text = asr.label.substringBefore(" (") + if (isInstalled) "" else " · Get",
                                    maxLines = 2,
                                )
                            },
                            leadingIcon = if (!isInstalled) {
                                {
                                    Icon(
                                        imageVector = Icons.Default.Download,
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            } else {
                                null
                            },
                            colors = FilterChipDefaults.filterChipColors(
                                containerColor = colors.bgSunken,
                                labelColor = colors.fg,
                                iconColor = colors.fgMuted,
                                selectedContainerColor = colors.brandSoft.compositeOver(colors.bgRaised),
                                selectedLabelColor = colors.brandText,
                                selectedLeadingIconColor = colors.brandText,
                            ),
                            border = FilterChipDefaults.filterChipBorder(
                                enabled = true,
                                selected = isSelected,
                                borderColor = colors.border,
                                selectedBorderColor = colors.brandLine,
                            ),
                            modifier = Modifier.heightIn(min = 48.dp),
                        )
                    }
                }

                // Category-grouped Model Cards
                val categoryOrder = listOf(
                    ModelCategory.VAD to "Voice Activity Detection",
                    ModelCategory.ASR to "Speech-to-Text",
                    ModelCategory.TTS to "Neural Voice Output",
                    ModelCategory.LLM to "On-Device Language Models",
                )
                for ((cat, heading) in categoryOrder) {
                    val specs = ModelManifest.ALL.filter { it.category == cat }
                    if (specs.isNotEmpty()) {
                        HorizontalDivider(color = colors.border)
                        Text(
                            text = heading,
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.brandText,
                        )
                        for (spec in specs) {
                            val dlState = state.modelStates[spec.id] ?: ModelDownloadState.Idle
                            ModelArtifactRow(
                                spec = spec,
                                dlState = dlState,
                                colors = colors,
                                compactFontLayout = fontScale >= 1.5f,
                                onDownload = {
                                    haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                    onDownloadModel(spec)
                                },
                                onCancel = {
                                    haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                    onCancelDownload(spec.id)
                                },
                                onRequestDelete = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    pendingDeleteModel = spec
                                },
                            )
                        }
                    }
                }
            }
        }

        // 2. Companion Connection & Security Card
        val connectionAnimModifier = if (reducedMotion || inspection) {
            Modifier
        } else {
            Modifier.animateContentSize(AncillaMotion.SpatialGentleSize)
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .then(connectionAnimModifier)
                .ancillaCardSurface(
                    cornerRadius = AncillaRadii.runCard,
                    containerColor = colors.bgRaised,
                    borderColor = colors.border,
                    colors = colors,
                ),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsSectionEyebrow(title = "Companion Connection & Security", colors = colors)

                val (connTitle, connSubtitle, connIcon, connColor) = when (state.connection.mode) {
                    ConnectionMode.LAN -> Quadruple(
                        "Connected · Local Wi-Fi",
                        "Encrypted LAN connection with pinned desktop certificate.",
                        Icons.Default.CloudDone,
                        colors.okText,
                    )
                    ConnectionMode.REMOTE -> Quadruple(
                        "Connected · Remote Tunnel",
                        "Reachable anywhere over secure HTTPS tunnel.",
                        Icons.Default.CloudDone,
                        colors.cyberText,
                    )
                    ConnectionMode.CONNECTING -> Quadruple(
                        "Connecting to Desktop",
                        "Probing local network and remote tunnel...",
                        Icons.Default.Refresh,
                        colors.warnText,
                    )
                    ConnectionMode.OFFLINE -> Quadruple(
                        "Offline · Local Continuity",
                        "Desktop unreachable. Voice & notes queue locally.",
                        Icons.Default.CloudOff,
                        colors.fgMuted,
                    )
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = connIcon,
                        contentDescription = null,
                        tint = connColor,
                        modifier = Modifier.size(22.dp),
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = connTitle,
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.fg,
                        )
                        Text(
                            text = connSubtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgMuted,
                        )
                    }
                }

                if (compactFontLayout) {
                    Column(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Button(
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                onReconnectSync()
                            },
                            enabled = !state.syncBusy,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.brand,
                                contentColor = colors.brandFg,
                            ),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp),
                        ) {
                            Text(
                                text = if (state.syncBusy) "Syncing..." else "Reconnect & Sync",
                                maxLines = 2,
                                textAlign = TextAlign.Center,
                            )
                        }
                        OutlinedButton(
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onPreviewContext("What do you remember about my rules?")
                            },
                            border = BorderStroke(1.dp, colors.borderStrong),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.fg),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp),
                        ) {
                            Text(
                                text = "Inspect Prompt",
                                maxLines = 2,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                } else {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Button(
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                onReconnectSync()
                            },
                            enabled = !state.syncBusy,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.brand,
                                contentColor = colors.brandFg,
                            ),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp),
                        ) {
                            Text(
                                text = if (state.syncBusy) "Syncing..." else "Reconnect & Sync",
                                maxLines = 2,
                                textAlign = TextAlign.Center,
                            )
                        }
                        OutlinedButton(
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onPreviewContext("What do you remember about my rules?")
                            },
                            border = BorderStroke(1.dp, colors.borderStrong),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.fg),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp),
                        ) {
                            Text(
                                text = "Inspect Prompt",
                                maxLines = 2,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                }

                OutlinedButton(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            Intent(Settings.Panel.ACTION_WIFI)
                        } else {
                            Intent(Settings.ACTION_WIFI_SETTINGS)
                        }
                        runCatching { context.startActivity(intent) }
                            .onFailure {
                                runCatching { context.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
                            }
                    },
                    border = BorderStroke(1.dp, colors.borderStrong),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.fg),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Wifi,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = "Choose Wi-Fi / Private Hotspot",
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = TextAlign.Center,
                    )
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(AncillaRadii.phaseCapsule))
                        .toggleable(
                            value = state.autoReconnectEnabled,
                            role = Role.Switch,
                            onValueChange = { enabled ->
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onToggleAutoReconnect(enabled)
                            },
                        ),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .padding(top = 4.dp, bottom = 4.dp, end = 8.dp),
                    ) {
                        Text(
                            text = "Auto-reconnect on network change",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.fg,
                        )
                        Text(
                            text = "Automatically re-probes LAN, Private Wi-Fi, and Tailscale when connectivity shifts.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgMuted,
                        )
                    }
                    Switch(
                        checked = state.autoReconnectEnabled,
                        onCheckedChange = null,
                        colors = SwitchDefaults.colors(
                            checkedThumbColor = colors.brandFg,
                            checkedTrackColor = colors.brand,
                            uncheckedThumbColor = colors.fgMuted,
                            uncheckedTrackColor = colors.bgSunken,
                            uncheckedBorderColor = colors.borderStrong,
                        ),
                    )
                }

                TextButton(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        showTechnicalDetails = !showTechnicalDetails
                    },
                    colors = ButtonDefaults.textButtonColors(contentColor = colors.brandText),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text(
                        text = if (showTechnicalDetails) {
                            "Hide Technical Details"
                        } else {
                            "Technical Details (IDs, SPKI Pin, URLs)"
                        },
                        style = MaterialTheme.typography.labelMedium,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                    Icon(
                        imageVector = if (showTechnicalDetails) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                }

                AnimatedVisibility(
                    visible = showTechnicalDetails,
                    enter = if (reducedMotion || inspection) EnterTransition.None else fadeIn() + expandVertically(),
                    exit = if (reducedMotion || inspection) ExitTransition.None else fadeOut() + shrinkVertically(),
                ) {
                    val creds = state.credentials
                    Surface(
                        color = colors.bgSunken,
                        shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
                        border = BorderStroke(1.dp, colors.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                "Android App: v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fg,
                            )
                            Text(
                                "Desktop Host: ${state.connection.serverVersion?.let { "v$it" } ?: "unknown"}",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fg,
                            )
                            state.connection.tunnelMode?.takeIf { it.isNotBlank() }?.let { tm ->
                                Text(
                                    "Tunnel Mode: $tm",
                                    style = AncillaTextStyles.numericMono,
                                    color = colors.fg,
                                )
                            }
                            Text(
                                "Active URL: ${state.connection.activeUrl ?: "none"}",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgMuted,
                            )
                            Text(
                                "Server ID: ${creds?.serverId ?: "-"}",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgMuted,
                            )
                            Text(
                                "Device ID: ${creds?.deviceId ?: "-"}",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgMuted,
                            )
                            Text(
                                "SPKI Pin: ${creds?.certPinSha256?.take(22)?.let { "$it..." } ?: "none"}",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgMuted,
                            )
                            Text(
                                "LAN URLs: ${creds?.lanUrls?.joinToString(", ")?.ifBlank { "none" } ?: "none"}",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgMuted,
                            )
                            Text(
                                "Remote URL: ${creds?.remoteUrl ?: "none"}",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgMuted,
                            )
                            if (state.discoveredLanUrls.isNotEmpty()) {
                                Text(
                                    "NSD Discovered: ${state.discoveredLanUrls.joinToString(", ")}",
                                    style = AncillaTextStyles.numericMono,
                                    color = colors.okText,
                                )
                            }
                        }
                    }
                }

                AnimatedVisibility(
                    visible = state.contextPreview != null,
                    enter = if (reducedMotion || inspection) {
                        EnterTransition.None
                    } else {
                        fadeIn(tween(AncillaMotion.DurDisclosureMs)) +
                            expandVertically(AncillaMotion.SpatialGentleSize)
                    },
                    exit = if (reducedMotion || inspection) {
                        ExitTransition.None
                    } else {
                        fadeOut(tween(AncillaMotion.DurMicroMs)) +
                            shrinkVertically(AncillaMotion.SpatialGentleSize)
                    },
                ) {
                    state.contextPreview?.let { preview ->
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .ancillaSunkenSurface(
                                    cornerRadius = AncillaRadii.phaseCapsule,
                                    colors = colors,
                                ),
                        ) {
                            Column(
                                modifier = Modifier.padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = "Assembled Offline Prompt Preview",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = colors.brandText,
                                )
                                Text(
                                    text = preview,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.fgMuted,
                                )
                                OutlinedButton(
                                    onClick = onClearPreview,
                                    border = BorderStroke(1.dp, colors.borderStrong),
                                    colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.fg),
                                    modifier = Modifier.heightIn(min = 48.dp),
                                ) {
                                    Text("Close Preview")
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. Voice Latency & Hardware Telemetry Grid
        val diag = state.voiceDiagnostics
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
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SettingsSectionEyebrow(title = "Voice Latency & Hardware", colors = colors)

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Speed,
                        contentDescription = null,
                        tint = colors.brandText,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = "Voice Latency & Hardware",
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.fg,
                    )
                }

                if (compactFontLayout) {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        MetricTile(
                            label = "Offline EOS -> Audio",
                            value = diag.offlineMedianMs?.let { "${it} ms" } ?: "—",
                            sub = "${diag.offlineTurnCount} turns",
                            colors = colors,
                            useRollingDigits = diag.offlineMedianMs != null,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        MetricTile(
                            label = "Connected EOS -> Audio",
                            value = diag.connectedMedianMs?.let { "${it} ms" } ?: "—",
                            sub = "${diag.connectedTurnCount} turns",
                            colors = colors,
                            useRollingDigits = diag.connectedMedianMs != null,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        MetricTile(
                            label = "Barge-Ins",
                            value = "${diag.bargeInCount}",
                            sub = "Last heard ${diag.lastHeardOffsetChars} ch",
                            colors = colors,
                            useRollingDigits = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        MetricTile(
                            label = "Hardware AEC",
                            value = if (diag.aecEnabled) "Active" else "Unavailable",
                            sub = if (diag.aecEnabled) "Echo canceller on" else "Software fallback",
                            colors = colors,
                            valueColor = if (diag.aecEnabled) colors.okText else colors.fgMuted,
                            useRollingDigits = false,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        MetricTile(
                            label = "Offline EOS -> Audio",
                            value = diag.offlineMedianMs?.let { "${it} ms" } ?: "—",
                            sub = "${diag.offlineTurnCount} turns",
                            colors = colors,
                            useRollingDigits = diag.offlineMedianMs != null,
                            modifier = Modifier.weight(1f),
                        )
                        MetricTile(
                            label = "Connected EOS -> Audio",
                            value = diag.connectedMedianMs?.let { "${it} ms" } ?: "—",
                            sub = "${diag.connectedTurnCount} turns",
                            colors = colors,
                            useRollingDigits = diag.connectedMedianMs != null,
                            modifier = Modifier.weight(1f),
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        MetricTile(
                            label = "Barge-Ins",
                            value = "${diag.bargeInCount}",
                            sub = "Last heard ${diag.lastHeardOffsetChars} ch",
                            colors = colors,
                            useRollingDigits = true,
                            modifier = Modifier.weight(1f),
                        )
                        MetricTile(
                            label = "Hardware AEC",
                            value = if (diag.aecEnabled) "Active" else "Unavailable",
                            sub = if (diag.aecEnabled) "Echo canceller on" else "Software fallback",
                            colors = colors,
                            valueColor = if (diag.aecEnabled) colors.okText else colors.fgMuted,
                            useRollingDigits = false,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        text = "ASR: ${diag.activeAsrLabel}",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                    Text(
                        text = "TTS: ${diag.activeTtsLabel}",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                    Text(
                        text = "LLM: ${diag.activeLlmLabel} (${diag.activeBackendLabel})",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                }
            }
        }

        // 4. Synced Personality & Continuity
        val activeGoals = state.goals.count { it.status == "active" }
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
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SettingsSectionEyebrow(title = "Synced Personality & Continuity", colors = colors)

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Psychology,
                        contentDescription = null,
                        tint = colors.cyberText,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = "Synced Personality & Continuity",
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.fg,
                    )
                }
                Text(
                    text = "${state.profile.name} · ${state.profile.character.voice.archetype.name} (${state.profile.character.presence.name})",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.fg,
                )
                Text(
                    text = "Style: ${state.profile.communication.tone}, ${state.profile.communication.verbosity} · Context budget: ${state.profile.contextBudgetTokens} tokens",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fgMuted,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        RollingDigits(
                            value = "${state.memoryCount}",
                            style = AncillaTextStyles.numericMono,
                            color = colors.brandText,
                        )
                        Text(
                            text = "synced memories",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.brandText,
                        )
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        RollingDigits(
                            value = "$activeGoals",
                            style = AncillaTextStyles.numericMono,
                            color = colors.cyberText,
                        )
                        Text(
                            text = "active goals",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.cyberText,
                        )
                    }
                }
            }
        }

        // 4b. Desktop Providers & Connected Subscriptions (AI Subscriptions + Direct API separation)
        DesktopProvidersCard(
            providers = state.providers,
            busy = state.providersBusy,
            online = state.connection.mode != ConnectionMode.OFFLINE,
            onRefresh = {
                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                onRefreshProviders()
            },
        )

        // 4c. Tailnet Fleet & Local Model Mesh
        TailnetFleetCard(
            fleet = state.fleet,
            busy = state.fleetBusy,
            online = state.connection.mode != ConnectionMode.OFFLINE,
            onRefresh = {
                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                onRefreshFleet()
            },
            localRuntime = state.localRuntime,
            localRuntimeBusy = state.localRuntimeBusy,
            onLoadModel = onLoadModel,
            onUnloadModel = onUnloadModel,
        )

        // 5. Danger Zone (with confirmation dialog)
        OutlinedButton(
            onClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                showUnpairConfirm = true
            },
            border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.55f)),
            colors = ButtonDefaults.outlinedButtonColors(
                containerColor = colors.dangerSoft.compositeOver(colors.bg),
                contentColor = colors.dangerText,
            ),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp),
        ) {
            Text(
                text = "Unpair & Clear Local Continuity",
                maxLines = 2,
                textAlign = TextAlign.Center,
            )
        }

        Text(
            text = buildString {
                append("Ancilla Android v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})")
                state.connection.serverVersion?.takeIf { it.isNotBlank() }?.let { sv ->
                    append(" · Desktop v$sv")
                }
            },
            style = MaterialTheme.typography.labelSmall,
            color = colors.fgMuted,
            modifier = Modifier.align(Alignment.CenterHorizontally),
        )

        Spacer(modifier = Modifier.height(8.dp))
    }
}

@Composable
private fun MetricTile(
    label: String,
    value: String,
    sub: String,
    colors: AncillaExtendedColors,
    modifier: Modifier = Modifier,
    valueColor: Color = colors.fg,
    useRollingDigits: Boolean = false,
) {
    Box(
        modifier = modifier.ancillaSunkenSurface(
            cornerRadius = AncillaRadii.phaseCapsule,
            colors = colors,
        ),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = colors.fgMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (useRollingDigits) {
                RollingDigits(
                    value = value,
                    style = AncillaTextStyles.metricHero,
                    color = valueColor,
                )
            } else {
                Text(
                    text = value,
                    style = AncillaTextStyles.metricHero,
                    color = valueColor,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                text = sub,
                style = MaterialTheme.typography.labelSmall,
                color = colors.fgSubtle,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun ModelArtifactRow(
    spec: ModelArtifactSpec,
    dlState: ModelDownloadState,
    colors: AncillaExtendedColors,
    compactFontLayout: Boolean,
    onDownload: () -> Unit,
    onCancel: () -> Unit,
    onRequestDelete: () -> Unit,
) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaSunkenSurface(
                cornerRadius = AncillaRadii.phaseCapsule,
                borderColor = if (dlState is ModelDownloadState.Installed) {
                    colors.ok.copy(alpha = 0.35f)
                } else {
                    colors.border
                },
                colors = colors,
            ),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (compactFontLayout) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    ModelArtifactTitleColumn(spec = spec, colors = colors)
                    ModelArtifactActionButton(
                        dlState = dlState,
                        colors = colors,
                        fillWidth = true,
                        onDownload = onDownload,
                        onCancel = onCancel,
                        onRequestDelete = onRequestDelete,
                    )
                }
            } else {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ModelArtifactTitleColumn(
                        spec = spec,
                        colors = colors,
                        modifier = Modifier
                            .weight(1f)
                            .padding(end = 10.dp),
                    )
                    ModelArtifactActionButton(
                        dlState = dlState,
                        colors = colors,
                        fillWidth = false,
                        onDownload = onDownload,
                        onCancel = onCancel,
                        onRequestDelete = onRequestDelete,
                    )
                }
            }

            when (dlState) {
                is ModelDownloadState.Downloading -> {
                    val pct = (dlState.progress * 100f).roundToInt()
                    LinearProgressIndicator(
                        progress = { dlState.progress },
                        color = colors.brand,
                        trackColor = colors.bgRaised,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(50)),
                    )
                    Text(
                        text = "Downloading $pct% (${AncillaFormatters.formatBytes(dlState.bytesDownloaded)} / ${AncillaFormatters.formatBytes(dlState.totalBytes)})",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.brandText,
                    )
                }
                is ModelDownloadState.Verifying -> {
                    LinearProgressIndicator(
                        color = colors.cyber,
                        trackColor = colors.bgRaised,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(50)),
                    )
                    Text(
                        "Verifying SHA-256...",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.cyberText,
                    )
                }
                is ModelDownloadState.Extracting -> {
                    LinearProgressIndicator(
                        color = colors.cyber,
                        trackColor = colors.bgRaised,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(50)),
                    )
                    Text(
                        "Extracting archive...",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.cyberText,
                    )
                }
                is ModelDownloadState.Failed -> {
                    Text(
                        text = "Error: ${dlState.error}",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.dangerText,
                    )
                }
                is ModelDownloadState.Installed -> {
                    Text(
                        text = "Installed & SHA-256 verified",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.okText,
                    )
                }
                is ModelDownloadState.Cancelled -> {
                    Text(
                        text = "Paused / Cancelled",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.fgMuted,
                    )
                }
                is ModelDownloadState.Idle -> {
                    Text(
                        text = spec.description,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                }
            }
        }
    }
}

@Composable
private fun ModelArtifactTitleColumn(
    spec: ModelArtifactSpec,
    colors: AncillaExtendedColors,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = "${spec.label} (${AncillaFormatters.formatBytes(spec.totalBytes)})",
            style = MaterialTheme.typography.titleSmall,
            color = colors.fg,
        )
        Text(
            text = "${spec.license} · ${if (spec.required) "Required" else if (spec.recommendedDefault) "Recommended" else "Optional"} · min ${spec.minRamMb} MB RAM",
            style = MaterialTheme.typography.labelSmall,
            color = colors.fgMuted,
        )
    }
}

@Composable
private fun ModelArtifactActionButton(
    dlState: ModelDownloadState,
    colors: AncillaExtendedColors,
    fillWidth: Boolean,
    onDownload: () -> Unit,
    onCancel: () -> Unit,
    onRequestDelete: () -> Unit,
) {
    val sizeModifier = if (fillWidth) {
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
    } else {
        Modifier.heightIn(min = 48.dp)
    }
    when (dlState) {
        is ModelDownloadState.Installed -> {
            OutlinedButton(
                onClick = onRequestDelete,
                border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.55f)),
                colors = ButtonDefaults.outlinedButtonColors(
                    containerColor = colors.dangerSoft.compositeOver(colors.bgSunken),
                    contentColor = colors.dangerText,
                ),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                modifier = sizeModifier,
            ) {
                Icon(
                    imageVector = Icons.Default.DeleteOutline,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                )
                Spacer(modifier = Modifier.width(4.dp))
                Text("Delete", maxLines = 1, softWrap = false)
            }
        }
        is ModelDownloadState.Downloading,
        is ModelDownloadState.Verifying,
        is ModelDownloadState.Extracting -> {
            OutlinedButton(
                onClick = onCancel,
                border = BorderStroke(1.dp, colors.borderStrong),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.fg),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                modifier = sizeModifier,
            ) {
                Text("Cancel", maxLines = 1, softWrap = false)
            }
        }
        is ModelDownloadState.Cancelled, is ModelDownloadState.Failed -> {
            Button(
                onClick = onDownload,
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.brand,
                    contentColor = colors.brandFg,
                ),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                modifier = sizeModifier,
            ) {
                Text("Resume", maxLines = 1, softWrap = false)
            }
        }
        is ModelDownloadState.Idle -> {
            Button(
                onClick = onDownload,
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.brand,
                    contentColor = colors.brandFg,
                ),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                modifier = sizeModifier,
            ) {
                Text("Download", maxLines = 1, softWrap = false)
            }
        }
    }
}

private data class Quadruple<A, B, C, D>(
    val first: A,
    val second: B,
    val third: C,
    val fourth: D,
)
