package com.ancilla.companion.ui.settings

import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CloudDone
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Psychology
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Speed
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.WarningAmber
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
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
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.ancilla.companion.BuildConfig
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionProviderSummary
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.FleetMachineView
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.models.ModelCategory
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaPalette
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaExtendedColors
import java.util.Locale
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
) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val extended = LocalAncillaExtendedColors.current

    var showTechnicalDetails by remember { mutableStateOf(false) }
    var showUnpairConfirm by remember { mutableStateOf(false) }
    var pendingDeleteModel by remember { mutableStateOf<ModelArtifactSpec?>(null) }
    var pendingDownloadChoice by remember { mutableStateOf<ModelArtifactSpec?>(null) }

    if (showUnpairConfirm) {
        AlertDialog(
            onDismissRequest = { showUnpairConfirm = false },
            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            title = { Text("Unpair this device?") },
            text = {
                Text(
                    "This removes your stored desktop credentials and clears locally cached continuity threads, memories, and goals on this device.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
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
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) {
                    Text("Unpair & Clear")
                }
            },
            dismissButton = {
                TextButton(onClick = { showUnpairConfirm = false }) {
                    Text("Cancel")
                }
            },
        )
    }

    pendingDeleteModel?.let { spec ->
        AlertDialog(
            onDismissRequest = { pendingDeleteModel = null },
            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            title = { Text("Delete ${spec.label}?") },
            text = {
                Text(
                    "Frees ${AncillaFormatters.formatBytes(spec.totalBytes)} of storage. You can re-download it anytime.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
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
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) {
                    Text("Delete")
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteModel = null }) {
                    Text("Cancel")
                }
            },
        )
    }

    pendingDownloadChoice?.let { spec ->
        AlertDialog(
            onDismissRequest = { pendingDownloadChoice = null },
            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            title = { Text("Download ${spec.label}?") },
            text = {
                Text(
                    "${spec.description}\n\nSize: ${AncillaFormatters.formatBytes(spec.totalBytes)} · Min RAM: ${spec.minRamMb} MB",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                        pendingDownloadChoice = null
                        onDownloadModel(spec)
                    },
                ) {
                    Text("Download")
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDownloadChoice = null }) {
                    Text("Cancel")
                }
            },
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // 1. Offline Readiness Hero & Model Manager (first for instant access from Model Manager button)
        val summary = state.modelSummary
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            shape = MaterialTheme.shapes.large,
            border = BorderStroke(
                1.dp,
                if (summary.isVoicePipelineReady) {
                    MaterialTheme.colorScheme.tertiary.copy(alpha = 0.45f)
                } else {
                    extended.amberWarning.copy(alpha = 0.55f)
                },
            ),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(
                            imageVector = if (summary.isVoicePipelineReady) {
                                Icons.Default.CheckCircle
                            } else {
                                Icons.Default.WarningAmber
                            },
                            contentDescription = null,
                            tint = if (summary.isVoicePipelineReady) {
                                MaterialTheme.colorScheme.tertiary
                            } else {
                                extended.amberWarning
                            },
                            modifier = Modifier.size(22.dp),
                        )
                        Column {
                            Text(
                                text = if (summary.isVoicePipelineReady) {
                                    "Offline Voice Ready"
                                } else {
                                    "Offline Setup Needed"
                                },
                                style = MaterialTheme.typography.titleMedium,
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            Text(
                                text = if (summary.isVoicePipelineReady) {
                                    "VAD + Streaming ASR + Neural TTS + On-Device LLM"
                                } else {
                                    "Download the default pack to speak without internet."
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                // Storage usage bar
                val totalSpace = (summary.usedBytes + summary.freeBytes).coerceAtLeast(1L)
                val usedRatio = (summary.usedBytes.toFloat() / totalSpace.toFloat()).coerceIn(0f, 1f)
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = "Models: ${AncillaFormatters.formatBytes(summary.usedBytes)}",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        Text(
                            text = "Free: ${AncillaFormatters.formatBytes(summary.freeBytes)}",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    LinearProgressIndicator(
                        progress = { usedRatio.coerceAtLeast(0.03f) },
                        color = MaterialTheme.colorScheme.primary,
                        trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp),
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
                            containerColor = MaterialTheme.colorScheme.primary,
                            contentColor = MaterialTheme.colorScheme.onPrimary,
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
                        Text("Download Default Offline Pack ($defaultPackSize)")
                    }
                }

                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

                Text(
                    text = "Active On-Device AI",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurface,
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
                                    maxLines = 1,
                                    softWrap = false,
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
                                selectedContainerColor = MaterialTheme.colorScheme.primaryContainer,
                                selectedLabelColor = MaterialTheme.colorScheme.onPrimaryContainer,
                            ),
                        )
                    }
                }

                Text(
                    text = "Active Speech-to-Text (ASR)",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurface,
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
                                    maxLines = 1,
                                    softWrap = false,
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
                                selectedContainerColor = MaterialTheme.colorScheme.primaryContainer,
                                selectedLabelColor = MaterialTheme.colorScheme.onPrimaryContainer,
                            ),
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
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        Text(
                            text = heading,
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.primary,
                        )
                        for (spec in specs) {
                            val dlState = state.modelStates[spec.id] ?: ModelDownloadState.Idle
                            ModelArtifactRow(
                                spec = spec,
                                dlState = dlState,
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
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            shape = MaterialTheme.shapes.large,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier
                .fillMaxWidth()
                .animateContentSize(AncillaMotion.SpatialGentleSize),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val (connTitle, connSubtitle, connIcon, connColor) = when (state.connection.mode) {
                    ConnectionMode.LAN -> Quadruple(
                        "Connected · Local Wi-Fi",
                        "Encrypted LAN connection with pinned desktop certificate.",
                        Icons.Default.CloudDone,
                        MaterialTheme.colorScheme.tertiary,
                    )
                    ConnectionMode.REMOTE -> Quadruple(
                        "Connected · Remote Tunnel",
                        "Reachable anywhere over secure HTTPS tunnel.",
                        Icons.Default.CloudDone,
                        MaterialTheme.colorScheme.primary,
                    )
                    ConnectionMode.CONNECTING -> Quadruple(
                        "Connecting to Desktop",
                        "Probing local network and remote tunnel...",
                        Icons.Default.Refresh,
                        extended.amberWarning,
                    )
                    ConnectionMode.OFFLINE -> Quadruple(
                        "Offline · Local Continuity",
                        "Desktop unreachable. Voice & notes queue locally.",
                        Icons.Default.CloudOff,
                        MaterialTheme.colorScheme.onSurfaceVariant,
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
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        Text(
                            text = connSubtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }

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
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp),
                    ) {
                        Text(
                            text = if (state.syncBusy) "Syncing..." else "Reconnect & Sync",
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    OutlinedButton(
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                            onPreviewContext("What do you remember about my rules?")
                        },
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp),
                    ) {
                        Text(
                            text = "Inspect Prompt",
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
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
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 46.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Default.Wifi,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(modifier = Modifier.width(6.dp))
                        Text("Choose Wi-Fi / Private Hotspot")
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                        Text(
                            text = "Auto-reconnect on network change",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        Text(
                            text = "Automatically re-probes LAN, Private Wi-Fi, and Tailscale when connectivity shifts.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(
                        checked = state.autoReconnectEnabled,
                        onCheckedChange = { enabled ->
                            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                            onToggleAutoReconnect(enabled)
                        },
                    )
                }

                TextButton(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        showTechnicalDetails = !showTechnicalDetails
                    },
                    contentPadding = PaddingValues(horizontal = 4.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = if (showTechnicalDetails) "Hide Technical Details" else "Technical Details (IDs, SPKI Pin, URLs)",
                        style = MaterialTheme.typography.labelMedium,
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                    Icon(
                        imageVector = if (showTechnicalDetails) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                    )
                }

                AnimatedVisibility(
                    visible = showTechnicalDetails,
                    enter = fadeIn() + expandVertically(),
                    exit = fadeOut() + shrinkVertically(),
                ) {
                    val creds = state.credentials
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceContainerLowest,
                        shape = MaterialTheme.shapes.small,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text("Android App: v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})", style = AncillaTextStyles.numericMono)
                            Text("Desktop Host: ${state.connection.serverVersion?.let { "v$it" } ?: "unknown"}", style = AncillaTextStyles.numericMono)
                            state.connection.tunnelMode?.takeIf { it.isNotBlank() }?.let { tm ->
                                Text("Tunnel Mode: $tm", style = AncillaTextStyles.numericMono)
                            }
                            Text("Active URL: ${state.connection.activeUrl ?: "none"}", style = AncillaTextStyles.numericMono)
                            Text("Server ID: ${creds?.serverId ?: "-"}", style = AncillaTextStyles.numericMono)
                            Text("Device ID: ${creds?.deviceId ?: "-"}", style = AncillaTextStyles.numericMono)
                            Text(
                                "SPKI Pin: ${creds?.certPinSha256?.take(22)?.let { "$it..." } ?: "none"}",
                                style = AncillaTextStyles.numericMono,
                            )
                            Text(
                                "LAN URLs: ${creds?.lanUrls?.joinToString(", ")?.ifBlank { "none" } ?: "none"}",
                                style = AncillaTextStyles.numericMono,
                            )
                            Text(
                                "Remote URL: ${creds?.remoteUrl ?: "none"}",
                                style = AncillaTextStyles.numericMono,
                            )
                            if (state.discoveredLanUrls.isNotEmpty()) {
                                Text(
                                    "NSD Discovered: ${state.discoveredLanUrls.joinToString(", ")}",
                                    style = AncillaTextStyles.numericMono,
                                    color = MaterialTheme.colorScheme.tertiary,
                                )
                            }
                        }
                    }
                }

                AnimatedVisibility(visible = state.contextPreview != null) {
                    state.contextPreview?.let { preview ->
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceContainerLowest,
                            shape = MaterialTheme.shapes.small,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = "Assembled Offline Prompt Preview",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                                Text(
                                    text = preview,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                OutlinedButton(onClick = onClearPreview) {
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
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            shape = MaterialTheme.shapes.large,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Speed,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = "Voice Latency & Hardware",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    MetricTile(
                        label = "Offline EOS -> Audio",
                        value = diag.offlineMedianMs?.let { "${it} ms" } ?: "—",
                        sub = "${diag.offlineTurnCount} turns",
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        label = "Connected EOS -> Audio",
                        value = diag.connectedMedianMs?.let { "${it} ms" } ?: "—",
                        sub = "${diag.connectedTurnCount} turns",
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
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        label = "Hardware AEC",
                        value = if (diag.aecEnabled) "Active" else "Unavailable",
                        sub = if (diag.aecEnabled) "Echo canceller on" else "Software fallback",
                        valueColor = if (diag.aecEnabled) {
                            MaterialTheme.colorScheme.tertiary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        modifier = Modifier.weight(1f),
                    )
                }

                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        text = "ASR: ${diag.activeAsrLabel}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        text = "TTS: ${diag.activeTtsLabel}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        text = "LLM: ${diag.activeLlmLabel} (${diag.activeBackendLabel})",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        // 4. Synced Personality & Continuity
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            shape = MaterialTheme.shapes.large,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Psychology,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.secondary,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = "Synced Personality & Continuity",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }
                Text(
                    text = "${state.profile.name} · ${state.profile.character.voice.archetype.name} (${state.profile.character.presence.name})",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    text = "Style: ${state.profile.communication.tone}, ${state.profile.communication.verbosity} · Context budget: ${state.profile.contextBudgetTokens} tokens",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "${state.memoryCount} synced memories · ${state.goals.count { it.status == "active" }} active goals",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
        }

        // 4b. Desktop Providers & Subscriptions (Provider-Agnostic Parity + OAuth Status)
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
        )

        // 5. Danger Zone (with confirmation dialog)
        OutlinedButton(
            onClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                showUnpairConfirm = true
            },
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.7f)),
            colors = ButtonDefaults.outlinedButtonColors(
                containerColor = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.4f),
                contentColor = MaterialTheme.colorScheme.error,
            ),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp),
        ) {
            Text("Unpair & Clear Local Continuity")
        }

        Text(
            text = buildString {
                append("Ancilla Android v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})")
                state.connection.serverVersion?.takeIf { it.isNotBlank() }?.let { sv ->
                    append(" · Desktop v$sv")
                }
            },
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.align(Alignment.CenterHorizontally),
        )

        Spacer(modifier = Modifier.height(8.dp))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DesktopProvidersCard(
    providers: CompanionProvidersResponse?,
    busy: Boolean,
    online: Boolean,
    onRefresh: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Icon(
                        imageVector = Icons.Default.AutoAwesome,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                    Column {
                        Text(
                            text = "Desktop Providers & Subscriptions",
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        val active = providers?.activeDefault
                        Text(
                            text = if (active != null && active.providerId.isNotBlank()) {
                                "Default: ${active.providerId}${active.modelId?.let { " · $it" }.orEmpty()}"
                            } else if (online) {
                                "Zero-friction CLIs, OAuth subscriptions & APIs"
                            } else {
                                "Connect to desktop to inspect configured providers"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                IconButton(onClick = onRefresh, enabled = online && !busy) {
                    if (busy) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                    } else {
                        Icon(
                            imageVector = Icons.Default.Refresh,
                            contentDescription = "Refresh desktop providers",
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            if (providers == null || providers.providers.isEmpty()) {
                Text(
                    text = if (online) "Tap refresh to inspect Desktop provider readiness." else "Offline — provider summary refreshes when connected.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                for (provider in providers.providers) {
                    ProviderStatusRow(provider = provider)
                }
            }
        }
    }
}

internal object SettingsStatusFormatters {
    fun providerBadgeLabel(provider: CompanionProviderSummary): String = when (provider.authState.lowercase(Locale.US)) {
        "authenticated" -> "Signed in"
        "ready" -> "Ready"
        "missing-key" -> "Missing key"
        "unauthenticated" -> when {
            provider.installed -> "Sign in"
            provider.autoProvision -> "Auto-install"
            else -> "Not installed"
        }
        else -> when {
            provider.installed -> "Ready"
            provider.autoProvision -> "Auto-install"
            else -> "Not installed"
        }
    }

    fun fleetSubtitle(fleet: CompanionFleetSnapshot?, online: Boolean): String = when {
        fleet == null -> if (online) "Inspect machines, GPUs & local model servers" else "Offline — reconnect to inspect fleet"
        fleet.tailscaleConnected -> {
            val onlineCount = fleet.machines.count { it.online }
            "${fleet.tailnet ?: "Tailscale"} · $onlineCount/${fleet.machines.size} online"
        }
        fleet.tailscaleInstalled == true -> "Tailscale installed · not signed in"
        !fleet.error.isNullOrBlank() -> "Tailscale unavailable · local host ready"
        else -> "Local host & private LAN model mesh"
    }
}

@Composable
private fun ProviderStatusRow(provider: CompanionProviderSummary) {
    val authState = provider.authState.lowercase(Locale.US)
    val authColor = when (authState) {
        "authenticated", "ready" -> AncillaPalette.BioEmerald
        "missing-key" -> AncillaPalette.AmberWarning
        "unauthenticated" -> if (provider.installed) AncillaPalette.AmberWarning else MaterialTheme.colorScheme.onSurfaceVariant
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    val statusBadge = SettingsStatusFormatters.providerBadgeLabel(provider)

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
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
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(authColor),
                    )
                    Text(
                        text = provider.displayName.ifBlank { provider.id },
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Surface(
                    color = authColor.copy(alpha = 0.14f),
                    shape = MaterialTheme.shapes.extraSmall,
                ) {
                    Text(
                        text = statusBadge,
                        style = MaterialTheme.typography.labelSmall,
                        color = authColor,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
            }

            val detailText = buildString {
                if (!provider.accountEmail.isNullOrBlank()) {
                    append(provider.accountEmail)
                } else if (!provider.authSummary.isNullOrBlank()) {
                    append(provider.authSummary)
                } else if (!provider.subscriptionSummary.isNullOrBlank()) {
                    append(provider.subscriptionSummary)
                }
                if (!provider.planTier.isNullOrBlank()) {
                    if (isNotEmpty()) append(" · ")
                    append(provider.planTier)
                }
                if (provider.accountCount > 0) {
                    if (isNotEmpty()) append(" · ")
                    append("${provider.accountCount} acct")
                }
            }
            if (detailText.isNotBlank()) {
                Text(
                    text = detailText,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TailnetFleetCard(
    fleet: CompanionFleetSnapshot?,
    busy: Boolean,
    online: Boolean,
    onRefresh: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Icon(
                        imageVector = Icons.Default.Dns,
                        contentDescription = null,
                        tint = AncillaPalette.BioEmerald,
                        modifier = Modifier.size(20.dp),
                    )
                    Column {
                        Text(
                            text = "Tailnet Fleet & GPU Mesh",
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        val sub = SettingsStatusFormatters.fleetSubtitle(fleet, online)
                        Text(
                            text = sub,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                IconButton(onClick = onRefresh, enabled = online && !busy) {
                    if (busy) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                    } else {
                        Icon(
                            imageVector = Icons.Default.Refresh,
                            contentDescription = "Refresh Tailnet fleet",
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            if (fleet == null) {
                Text(
                    text = if (online) "Tap refresh to discover Tailscale peers, GPUs, and local model servers." else "Connect to desktop to inspect your machine fleet.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                fleet.error?.takeIf { it.isNotBlank() }?.let { err ->
                    Text(
                        text = err,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                val displayMachines = if (fleet.machines.isNotEmpty()) {
                    fleet.machines
                } else {
                    fleet.localHardware?.let { hw ->
                        listOf(
                            FleetMachineView(
                                id = fleet.selfMachineId ?: "self",
                                hostname = hw.hostname.ifBlank { "Desktop Host" },
                                os = hw.platform,
                                online = true,
                                isSelf = true,
                                hardware = hw,
                            ),
                        )
                    }.orEmpty()
                }
                if (displayMachines.isEmpty()) {
                    Text(
                        text = "No Tailnet machines discovered yet.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    for (machine in displayMachines.take(8)) {
                        FleetMachineRow(machine = machine)
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FleetMachineRow(machine: FleetMachineView) {
    val dotColor = if (machine.online) AncillaPalette.BioEmerald else MaterialTheme.colorScheme.onSurfaceVariant
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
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
                            .background(dotColor),
                    )
                    Text(
                        text = machine.hostname.ifBlank { machine.id },
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (machine.isSelf) {
                        Surface(
                            color = MaterialTheme.colorScheme.primaryContainer,
                            shape = MaterialTheme.shapes.extraSmall,
                        ) {
                            Text(
                                text = "Host",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onPrimaryContainer,
                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
                            )
                        }
                    }
                }
                Text(
                    text = listOfNotNull(machine.os.ifBlank { null }, machine.tailscaleIp).joinToString(" · "),
                    style = AncillaTextStyles.numericMono,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // GPU telemetry chips
            val gpus = machine.hardware?.gpus.orEmpty()
            if (gpus.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    for (gpu in gpus.take(4)) {
                        val vramGbUsed = gpu.memoryUsedMiB / 1024.0
                        val vramGbTotal = gpu.memoryTotalMiB / 1024.0
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceContainerHigh,
                            shape = MaterialTheme.shapes.extraSmall,
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Memory,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.size(12.dp),
                                )
                                Text(
                                    text = String.format(
                                        Locale.US,
                                        "%s · %.1f/%.0fGB · %d%% · %d°C",
                                        gpu.name.removePrefix("NVIDIA GeForce ").take(18),
                                        vramGbUsed,
                                        vramGbTotal,
                                        gpu.utilizationPct,
                                        gpu.temperatureC,
                                    ),
                                    style = AncillaTextStyles.numericMono,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }
            }

            // Reachable local/Tailnet model servers & Vision/Slot badges
            val reachableServers = machine.modelServers.filter { it.reachable }
            if (reachableServers.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    for (srv in reachableServers.take(4)) {
                        val hasVision = srv.modelDetails.values.any { it.hasVision }
                        val maxSlots = srv.modelDetails.values.mapNotNull { it.parallelSlots }.maxOrNull()
                        val modelLabel = srv.activeModel ?: srv.models.firstOrNull() ?: srv.label
                        Surface(
                            color = AncillaPalette.BioEmerald.copy(alpha = 0.12f),
                            shape = MaterialTheme.shapes.extraSmall,
                            border = BorderStroke(1.dp, AncillaPalette.BioEmerald.copy(alpha = 0.35f)),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = buildString {
                                        append(srv.kind.ifBlank { "local" })
                                        append(": ")
                                        append(modelLabel.take(22))
                                        if (srv.models.size > 1) append(" (+${srv.models.size - 1})")
                                        if (maxSlots != null && maxSlots > 1) append(" · ${maxSlots}x")
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = AncillaPalette.BioEmerald,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (hasVision) {
                                    Icon(
                                        imageVector = Icons.Default.Visibility,
                                        contentDescription = "Vision model",
                                        tint = Color(0xFFA78BFA),
                                        modifier = Modifier.size(12.dp),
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

@Composable
private fun MetricTile(
    label: String,
    value: String,
    sub: String,
    modifier: Modifier = Modifier,
    valueColor: androidx.compose.ui.graphics.Color = MaterialTheme.colorScheme.onSurface,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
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
                style = AncillaTextStyles.metricHero,
                color = valueColor,
                maxLines = 1,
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

@Composable
private fun ModelArtifactRow(
    spec: ModelArtifactSpec,
    dlState: ModelDownloadState,
    onDownload: () -> Unit,
    onCancel: () -> Unit,
    onRequestDelete: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = MaterialTheme.shapes.medium,
        border = BorderStroke(
            width = 1.dp,
            color = if (dlState is ModelDownloadState.Installed) {
                MaterialTheme.colorScheme.tertiary.copy(alpha = 0.3f)
            } else {
                MaterialTheme.colorScheme.outlineVariant
            },
        ),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = "${spec.label} (${AncillaFormatters.formatBytes(spec.totalBytes)})",
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = "${spec.license} · ${if (spec.required) "Required" else if (spec.recommendedDefault) "Recommended" else "Optional"} · min ${spec.minRamMb} MB RAM",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                when (dlState) {
                    is ModelDownloadState.Installed -> {
                        OutlinedButton(
                            onClick = onRequestDelete,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.55f)),
                            colors = ButtonDefaults.outlinedButtonColors(
                                contentColor = MaterialTheme.colorScheme.error,
                            ),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                            modifier = Modifier.heightIn(min = 44.dp),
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
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                            modifier = Modifier.heightIn(min = 44.dp),
                        ) {
                            Text("Cancel", maxLines = 1, softWrap = false)
                        }
                    }
                    is ModelDownloadState.Cancelled, is ModelDownloadState.Failed -> {
                        Button(
                            onClick = onDownload,
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                            modifier = Modifier.heightIn(min = 44.dp),
                        ) {
                            Text("Resume", maxLines = 1, softWrap = false)
                        }
                    }
                    is ModelDownloadState.Idle -> {
                        Button(
                            onClick = onDownload,
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                            modifier = Modifier.heightIn(min = 44.dp),
                        ) {
                            Text("Download", maxLines = 1, softWrap = false)
                        }
                    }
                }
            }

            when (dlState) {
                is ModelDownloadState.Downloading -> {
                    val pct = (dlState.progress * 100f).roundToInt()
                    LinearProgressIndicator(
                        progress = { dlState.progress },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        text = "Downloading $pct% (${AncillaFormatters.formatBytes(dlState.bytesDownloaded)} / ${AncillaFormatters.formatBytes(dlState.totalBytes)})",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
                is ModelDownloadState.Verifying -> {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    Text("Verifying SHA-256...", style = MaterialTheme.typography.labelSmall)
                }
                is ModelDownloadState.Extracting -> {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    Text("Extracting archive...", style = MaterialTheme.typography.labelSmall)
                }
                is ModelDownloadState.Failed -> {
                    Text(
                        text = "Error: ${dlState.error}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                is ModelDownloadState.Installed -> {
                    Text(
                        text = "Installed & SHA-256 verified",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.tertiary,
                    )
                }
                is ModelDownloadState.Cancelled -> {
                    Text(
                        text = "Paused / Cancelled",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                is ModelDownloadState.Idle -> {
                    Text(
                        text = spec.description,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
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

@Preview(showBackground = true, backgroundColor = 0xFF04060A, widthDp = 360, heightDp = 900)
@Composable
private fun SettingsScreenReadyPreview() {
    AncillaTheme {
        SettingsScreen(
            state = PreviewFixtures.settingsReadyState,
            onReconnectSync = {},
            onPreviewContext = {},
            onClearPreview = {},
            onDownloadRecommendedModels = {},
            onDownloadModel = {},
            onCancelDownload = {},
            onDeleteModel = {},
            onSelectLlm = {},
            onSelectAsr = {},
            onUnpair = {},
        )
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF04060A, widthDp = 360, heightDp = 900)
@Composable
private fun SettingsScreenDownloadingPreview() {
    AncillaTheme {
        SettingsScreen(
            state = PreviewFixtures.settingsDownloadingState,
            onReconnectSync = {},
            onPreviewContext = {},
            onClearPreview = {},
            onDownloadRecommendedModels = {},
            onDownloadModel = {},
            onCancelDownload = {},
            onDeleteModel = {},
            onSelectLlm = {},
            onSelectAsr = {},
            onUnpair = {},
        )
    }
}
