package com.ancilla.companion.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.models.ModelCategory
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.ui.CompanionUiState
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
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Companion Connection", style = MaterialTheme.typography.titleMedium)
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                val creds = state.credentials
                Text("Mode: ${state.connection.mode.name}", style = MaterialTheme.typography.bodyMedium)
                Text("Active URL: ${state.connection.activeUrl ?: "none"}", style = MaterialTheme.typography.bodySmall)
                Text("Server ID: ${creds?.serverId ?: "-"}", style = MaterialTheme.typography.bodySmall)
                Text("Device ID: ${creds?.deviceId ?: "-"}", style = MaterialTheme.typography.bodySmall)
                Text(
                    "SPKI Pin: ${creds?.certPinSha256?.take(20)?.let { "$it..." } ?: "none"}",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    "LAN URLs: ${creds?.lanUrls?.joinToString(", ")?.ifBlank { "none" } ?: "none"}",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    "Remote URL: ${creds?.remoteUrl ?: "none"}",
                    style = MaterialTheme.typography.bodySmall,
                )
                if (state.discoveredLanUrls.isNotEmpty()) {
                    Text(
                        "NSD Discovered: ${state.discoveredLanUrls.joinToString(", ")}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.tertiary,
                    )
                }
            }
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
            Button(
                onClick = onReconnectSync,
                enabled = !state.syncBusy,
                modifier = Modifier.weight(1f),
            ) {
                Text(if (state.syncBusy) "Syncing..." else "Reconnect & Sync")
            }
            OutlinedButton(
                onClick = { onPreviewContext("What do you remember about my rules?") },
                modifier = Modifier.weight(1f),
            ) {
                Text("Inspect Prompt")
            }
        }

        state.contextPreview?.let { preview ->
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Assembled Offline Prompt Preview", style = MaterialTheme.typography.labelLarge)
                    Text(preview, style = MaterialTheme.typography.bodySmall)
                    OutlinedButton(onClick = onClearPreview) {
                        Text("Close Preview")
                    }
                }
            }
        }

        // Voice Diagnostics Card
        Text("Voice Diagnostics & Latency", style = MaterialTheme.typography.titleMedium)
        Card(modifier = Modifier.fillMaxWidth()) {
            val diag = state.voiceDiagnostics
            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    "Offline EOS -> Audio: last ${diag.offlineLastMs?.let { "${it}ms" } ?: "-"} · " +
                        "median ${diag.offlineMedianMs?.let { "${it}ms" } ?: "-"} (${diag.offlineTurnCount} turns)",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    "Connected EOS -> Audio: last ${diag.connectedLastMs?.let { "${it}ms" } ?: "-"} · " +
                        "median ${diag.connectedMedianMs?.let { "${it}ms" } ?: "-"} (${diag.connectedTurnCount} turns)",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    "Barge-Ins: ${diag.bargeInCount} · Last heard offset: ${diag.lastHeardOffsetChars} chars · " +
                        "AEC: ${if (diag.aecEnabled) "Enabled" else "Off/Unavailable"}",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text("ASR: ${diag.activeAsrLabel}", style = MaterialTheme.typography.bodySmall)
                Text("TTS: ${diag.activeTtsLabel}", style = MaterialTheme.typography.bodySmall)
                Text("LLM: ${diag.activeLlmLabel} (${diag.activeBackendLabel})", style = MaterialTheme.typography.bodySmall)
            }
        }

        // Offline Model Manager
        Text("Offline Voice & LLM Models", style = MaterialTheme.typography.titleMedium)
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val summary = state.modelSummary
                Text(
                    text = "Used: ${formatBytes(summary.usedBytes)} · Free: ${formatBytes(summary.freeBytes)}",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    text = if (summary.isVoicePipelineReady) {
                        "Offline voice pipeline ready (VAD + ASR + TTS + LLM)."
                    } else {
                        "Missing required models for full offline voice loop."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (summary.isVoicePipelineReady) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.tertiary
                    },
                )
                if (!summary.isVoicePipelineReady) {
                    Button(
                        onClick = onDownloadRecommendedModels,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Download Default Offline Pack (~787 MB)")
                    }
                }

                HorizontalDivider()
                Text("Active On-Device LLM", style = MaterialTheme.typography.labelLarge)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (llm in ModelManifest.ALL.filter { it.category == ModelCategory.LLM }) {
                        FilterChip(
                            selected = summary.activeLlmId == llm.id,
                            onClick = { onSelectLlm(llm.id) },
                            label = { Text(llm.label.substringBefore(" (")) },
                        )
                    }
                }

                Text("Active Streaming ASR", style = MaterialTheme.typography.labelLarge)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (asr in ModelManifest.ALL.filter { it.category == ModelCategory.ASR }) {
                        FilterChip(
                            selected = summary.activeAsrId == asr.id,
                            onClick = { onSelectAsr(asr.id) },
                            label = { Text(asr.label.substringBefore(" (")) },
                        )
                    }
                }

                HorizontalDivider()
                for (spec in ModelManifest.ALL) {
                    val dlState = state.modelStates[spec.id] ?: ModelDownloadState.Idle
                    ModelArtifactRow(
                        spec = spec,
                        dlState = dlState,
                        onDownload = { onDownloadModel(spec) },
                        onCancel = { onCancelDownload(spec.id) },
                        onDelete = { onDeleteModel(spec) },
                    )
                    if (spec != ModelManifest.ALL.last()) {
                        HorizontalDivider()
                    }
                }
            }
        }

        Text("Synced Personality & Continuity", style = MaterialTheme.typography.titleMedium)
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Assistant: ${state.profile.name}", style = MaterialTheme.typography.bodyMedium)
                Text(
                    "Archetype: ${state.profile.character.voice.archetype.name} · Presence: ${state.profile.character.presence.name}",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    "Style: ${state.profile.communication.tone}, ${state.profile.communication.verbosity} · Budget: ${state.profile.contextBudgetTokens} tokens",
                    style = MaterialTheme.typography.bodySmall,
                )
                Text("Synced Memories: ${state.memoryCount}", style = MaterialTheme.typography.bodySmall)
                Text("Active Goals: ${state.goals.count { it.status == "active" }}", style = MaterialTheme.typography.bodySmall)
            }
        }

        Button(
            onClick = onUnpair,
            colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text("Unpair & Clear Local Continuity")
        }
    }
}

@Composable
private fun ModelArtifactRow(
    spec: ModelArtifactSpec,
    dlState: ModelDownloadState,
    onDownload: () -> Unit,
    onCancel: () -> Unit,
    onDelete: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(
                    text = "${spec.label} (${formatBytes(spec.totalBytes)})",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = "${spec.license} · ${if (spec.required) "Required" else "Optional"} · min ${spec.minRamMb} MB RAM",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            when (dlState) {
                is ModelDownloadState.Installed -> {
                    OutlinedButton(onClick = onDelete) {
                        Text("Delete")
                    }
                }
                is ModelDownloadState.Downloading,
                is ModelDownloadState.Verifying,
                is ModelDownloadState.Extracting -> {
                    OutlinedButton(onClick = onCancel) {
                        Text("Cancel")
                    }
                }
                is ModelDownloadState.Cancelled, is ModelDownloadState.Failed -> {
                    Button(onClick = onDownload) {
                        Text("Resume")
                    }
                }
                is ModelDownloadState.Idle -> {
                    Button(onClick = onDownload) {
                        Text("Download")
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
                    text = "Downloading $pct% (${formatBytes(dlState.bytesDownloaded)} / ${formatBytes(dlState.totalBytes)})",
                    style = MaterialTheme.typography.labelSmall,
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
                    text = "Installed & verified",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            is ModelDownloadState.Cancelled -> {
                Text("Paused / Cancelled", style = MaterialTheme.typography.labelSmall)
            }
            is ModelDownloadState.Idle -> {
                Text(
                    text = spec.description,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

private fun formatBytes(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    val mb = bytes / (1024.0 * 1024.0)
    return if (mb >= 1024.0) {
        String.format(java.util.Locale.US, "%.2f GB", mb / 1024.0)
    } else if (mb >= 1.0) {
        String.format(java.util.Locale.US, "%.1f MB", mb)
    } else {
        "${bytes / 1024L} KB"
    }
}
