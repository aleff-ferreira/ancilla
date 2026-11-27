package com.ancilla.companion.ui.call

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.UtteranceRecord
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionUiState

@Composable
fun VoiceCallScreen(
    state: CompanionUiState,
    onToggleCall: () -> Unit,
    onPttChange: (Boolean) -> Unit,
    onToggleMute: () -> Unit,
    onInterrupt: () -> Unit,
    onHandoffMode: (VoiceProtocol.HandoffMode) -> Unit,
    onSendText: (String) -> Unit,
    onDecideApproval: (PendingApprovalItem, Boolean) -> Unit,
    onOpenModelManager: () -> Unit,
) {
    val context = LocalContext.current
    var draftText by remember { mutableStateOf("") }
    var pendingAudioAction by remember { mutableStateOf<(() -> Unit)?>(null) }

    val micPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            pendingAudioAction?.invoke()
        }
        pendingAudioAction = null
    }

    fun runWithMicPermission(action: () -> Unit) {
        val hasMic = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (hasMic) {
            action()
        } else {
            pendingAudioAction = action
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    val isCallActive = state.wsCallActive || state.offlineCallActive

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Thread & handoff header
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "Thread: ${state.activeConversationId}",
                    style = MaterialTheme.typography.labelLarge,
                )
                val diag = state.voiceDiagnostics
                val latencyParts = buildList {
                    state.endOfSpeechToFirstAudioMs?.let { add("First audio: ${it}ms") }
                    if (state.connection.mode == ConnectionMode.OFFLINE) {
                        diag.offlineMedianMs?.let { add("Med: ${it}ms") }
                    } else {
                        diag.connectedMedianMs?.let { add("Med: ${it}ms") }
                    }
                    add(if (diag.aecEnabled) "AEC on" else "State: ${state.callState.name.lowercase()}")
                }
                Text(
                    text = latencyParts.joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                FilterChip(
                    selected = state.handoffMode == VoiceProtocol.HandoffMode.COEXIST,
                    onClick = { onHandoffMode(VoiceProtocol.HandoffMode.COEXIST) },
                    label = { Text("Coexist") },
                )
                FilterChip(
                    selected = state.handoffMode == VoiceProtocol.HandoffMode.TRANSFER,
                    onClick = { onHandoffMode(VoiceProtocol.HandoffMode.TRANSFER) },
                    label = { Text("Transfer") },
                )
            }
        }

        if (!state.modelSummary.isVoicePipelineReady && state.connection.mode == ConnectionMode.OFFLINE) {
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(10.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "Offline voice models not fully provisioned.",
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f).padding(end = 8.dp),
                    )
                    OutlinedButton(onClick = onOpenModelManager) {
                        Text("Model Manager")
                    }
                }
            }
        }

        state.errorMessage?.let { err ->
            Surface(
                color = MaterialTheme.colorScheme.error.copy(alpha = 0.16f),
                shape = MaterialTheme.shapes.small,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    text = err,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(10.dp),
                )
            }
        }

        state.statusMessage?.let { msg ->
            Text(
                text = msg,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary,
            )
        }

        // Pending remote desktop approvals
        for (approval in state.pendingApprovals) {
            ApprovalCard(
                item = approval,
                onAllow = { onDecideApproval(approval, true) },
                onDeny = { onDecideApproval(approval, false) },
            )
        }

        // Live transcript list
        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (state.utterances.isEmpty() && state.partialTranscript.isBlank() && state.streamingAssistantText.isBlank()) {
                item {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = "Start a voice call, hold Push-to-Talk, or send a message below. Offline turns queue for idempotent sync.",
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.padding(14.dp),
                        )
                    }
                }
            }
            items(state.utterances, key = { "${it.id}-${it.turn}-${it.role}-${it.clientTurnId ?: ""}" }) { u ->
                TranscriptBubble(utterance = u)
            }
            if (state.partialTranscript.isNotBlank()) {
                item {
                    TranscriptPreviewBubble(role = "You (live)", text = state.partialTranscript)
                }
            }
            if (state.streamingAssistantText.isNotBlank()) {
                item {
                    TranscriptPreviewBubble(role = state.profile.name, text = state.streamingAssistantText)
                }
            }
        }

        // Prominent voice controls
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Button(
                onClick = {
                    if (isCallActive) {
                        onToggleCall()
                    } else {
                        runWithMicPermission { onToggleCall() }
                    }
                },
                colors = if (isCallActive) {
                    ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error)
                } else {
                    ButtonDefaults.buttonColors()
                },
                modifier = Modifier.weight(1f),
            ) {
                Icon(
                    imageVector = if (isCallActive) Icons.Default.CallEnd else Icons.Default.Call,
                    contentDescription = null,
                    modifier = Modifier.padding(end = 6.dp),
                )
                Text(if (isCallActive) "End Call" else "Hands-Free")
            }

            Button(
                onClick = {
                    if (state.pttDown) {
                        onPttChange(false)
                    } else {
                        runWithMicPermission { onPttChange(true) }
                    }
                },
                colors = if (state.pttDown) {
                    ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.tertiary)
                } else {
                    ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
                },
                modifier = Modifier.weight(1f),
            ) {
                Icon(Icons.Default.Mic, contentDescription = null, modifier = Modifier.padding(end = 6.dp))
                Text(if (state.pttDown) "Release PTT" else "Push to Talk")
            }

            IconButton(onClick = onToggleMute) {
                Icon(
                    imageVector = if (state.muted) Icons.Default.MicOff else Icons.Default.Mic,
                    contentDescription = if (state.muted) "Unmute" else "Mute",
                )
            }

            IconButton(onClick = onInterrupt) {
                Icon(
                    imageVector = Icons.Default.Stop,
                    contentDescription = "Interrupt reply",
                )
            }
        }

        // Text fallback input
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedTextField(
                value = draftText,
                onValueChange = { draftText = it },
                placeholder = { Text("Ask ${state.profile.name}...") },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            IconButton(
                onClick = {
                    val toSend = draftText
                    draftText = ""
                    onSendText(toSend)
                },
                enabled = draftText.isNotBlank(),
            ) {
                Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "Send message")
            }
        }
    }
}

@Composable
private fun TranscriptBubble(utterance: UtteranceRecord) {
    val isUser = utterance.role == "user"
    val container = if (isUser) {
        MaterialTheme.colorScheme.primaryContainer
    } else {
        MaterialTheme.colorScheme.surfaceVariant
    }
    Card(
        colors = CardDefaults.cardColors(containerColor = container),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = if (isUser) "You" else "Ancilla",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                val meta = buildList {
                    if (utterance.pendingSync) add("pending sync")
                    if (utterance.interrupted != 0) add("interrupted")
                    utterance.serverSeq?.let { add("#$it") }
                }.joinToString(" · ")
                if (meta.isNotEmpty()) {
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Text(text = utterance.text, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun TranscriptPreviewBubble(role: String, text: String) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Text(text = role, style = MaterialTheme.typography.labelSmall)
            Text(text = text, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun ApprovalCard(
    item: PendingApprovalItem,
    onAllow: () -> Unit,
    onDeny: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(text = "Desktop Approval · ${item.kind}", style = MaterialTheme.typography.labelSmall)
            Text(text = item.title, style = MaterialTheme.typography.titleSmall)
            if (item.detail.isNotBlank()) {
                Text(text = item.detail, style = MaterialTheme.typography.bodySmall)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = onAllow, modifier = Modifier.weight(1f)) {
                    Text(item.allowLabel)
                }
                OutlinedButton(onClick = onDeny, modifier = Modifier.weight(1f)) {
                    Text(item.denyLabel)
                }
            }
        }
    }
}
