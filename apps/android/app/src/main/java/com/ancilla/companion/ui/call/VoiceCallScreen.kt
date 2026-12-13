package com.ancilla.companion.ui.call

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.WarningAmber
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewFontScale
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.UtteranceRecord
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.AncillaOrbPanel
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaExtendedColors

@OptIn(ExperimentalLayoutApi::class)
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
    speechLevelProvider: () -> Float = { 0f },
    onClearError: () -> Unit = {},
    onClearStatus: () -> Unit = {},
) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val extended = LocalAncillaExtendedColors.current
    var draftText by remember { mutableStateOf("") }
    var pendingAudioAction by remember { mutableStateOf<(() -> Unit)?>(null) }
    val listState = rememberLazyListState()
    val imeVisible = WindowInsets.isImeVisible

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
    val totalTranscriptItems = state.utterances.size +
        (if (state.partialTranscript.isNotBlank()) 1 else 0) +
        (if (state.streamingAssistantText.isNotBlank()) 1 else 0)

    val activeThreadMeta = state.conversations.firstOrNull { it.id == state.activeConversationId }
    val threadDisplayTitle = AncillaFormatters.humanConversationTitle(
        id = state.activeConversationId,
        title = activeThreadMeta?.title.orEmpty(),
    )

    val hasAttentionContent =
        (!state.modelSummary.isVoicePipelineReady && state.connection.mode == ConnectionMode.OFFLINE) ||
            state.errorMessage != null ||
            !state.statusMessage.isNullOrBlank() ||
            state.pendingApprovals.isNotEmpty()

    BoxWithConstraints(
        modifier = Modifier.fillMaxSize(),
    ) {
        val isTightHeight = maxHeight < 520.dp
        val maxAlertHeight = (maxHeight * 0.40f).coerceAtLeast(140.dp)
        val useCompactOrb = isTightHeight ||
            imeVisible ||
            state.pendingApprovals.isNotEmpty() ||
            (state.utterances.isNotEmpty() && !isCallActive && state.partialTranscript.isBlank() && state.streamingAssistantText.isBlank()) ||
            state.utterances.size > 2
        val orbInList = isTightHeight || imeVisible
        val leadingItemsCount =
            (if (isTightHeight && hasAttentionContent) 1 else 0) +
                (if (orbInList) 1 else 0)

        LaunchedEffect(
            state.activeConversationId,
            state.utterances.size,
            state.partialTranscript.isNotBlank(),
            state.streamingAssistantText.isNotBlank(),
            leadingItemsCount,
        ) {
            if (totalTranscriptItems > 0) {
                listState.animateScrollToItem(leadingItemsCount + totalTranscriptItems - 1)
            }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 14.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // Context & Handoff Header
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        text = threadDisplayTitle,
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        val diag = state.voiceDiagnostics
                        val latencyMs = state.endOfSpeechToFirstAudioMs
                            ?: if (state.connection.mode == ConnectionMode.OFFLINE) diag.offlineMedianMs else diag.connectedMedianMs
                        if (latencyMs != null) {
                            MicroBadge(
                                text = "${latencyMs}ms",
                                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                                contentColor = MaterialTheme.colorScheme.primary,
                            )
                        }
                        if (diag.aecEnabled) {
                            MicroBadge(
                                text = "AEC",
                                containerColor = MaterialTheme.colorScheme.tertiaryContainer,
                                contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
                            )
                        }
                        state.activeDesktopModel?.takeIf { it.isNotBlank() && state.connection.mode != ConnectionMode.OFFLINE }?.let { model ->
                            MicroBadge(
                                text = model.take(18),
                                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                            )
                        }
                        Text(
                            text = if (state.handoffMode == VoiceProtocol.HandoffMode.COEXIST) {
                                "Shared with desktop"
                            } else {
                                "Transfers desktop call"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FilterChip(
                        selected = state.handoffMode == VoiceProtocol.HandoffMode.COEXIST,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                            onHandoffMode(VoiceProtocol.HandoffMode.COEXIST)
                        },
                        label = {
                            Text(
                                text = "Coexist",
                                maxLines = 1,
                                softWrap = false,
                            )
                        },
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = MaterialTheme.colorScheme.primaryContainer,
                            selectedLabelColor = MaterialTheme.colorScheme.onPrimaryContainer,
                        ),
                    )
                    FilterChip(
                        selected = state.handoffMode == VoiceProtocol.HandoffMode.TRANSFER,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                            onHandoffMode(VoiceProtocol.HandoffMode.TRANSFER)
                        },
                        label = {
                            Text(
                                text = "Transfer",
                                maxLines = 1,
                                softWrap = false,
                            )
                        },
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = MaterialTheme.colorScheme.secondaryContainer,
                            selectedLabelColor = MaterialTheme.colorScheme.onSecondaryContainer,
                        ),
                    )
                }
            }

            if (!isTightHeight && hasAttentionContent) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = maxAlertHeight)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    VoiceAttentionSections(
                        state = state,
                        onOpenModelManager = onOpenModelManager,
                        onClearError = onClearError,
                        onClearStatus = onClearStatus,
                        onDecideApproval = onDecideApproval,
                    )
                }
            }

            if (!orbInList) {
                // 120Hz Reactive Voice Orb & Waveform Centerpiece / Compact Strip
                AncillaOrbPanel(
                    callState = state.callState,
                    isCallActive = isCallActive,
                    isMuted = state.muted,
                    bargeInTick = state.bargeInTick,
                    speechLevelProvider = speechLevelProvider,
                    partialTranscript = if (!useCompactOrb) state.partialTranscript else "",
                    compact = useCompactOrb,
                    onOrbTap = {
                        when {
                            state.callState == VoiceProtocol.CallState.SPEAKING -> onInterrupt()
                            isCallActive -> onToggleCall()
                            else -> runWithMicPermission { onToggleCall() }
                        }
                    },
                    onToggleMute = onToggleMute,
                    onInterrupt = onInterrupt,
                )
            }

            // Live Transcript Stage
            LazyColumn(
                state = listState,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = if (isTightHeight && imeVisible) 48.dp else 120.dp)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (isTightHeight && hasAttentionContent) {
                    item(key = "tight_attention_sections") {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            VoiceAttentionSections(
                                state = state,
                                onOpenModelManager = onOpenModelManager,
                                onClearError = onClearError,
                                onClearStatus = onClearStatus,
                                onDecideApproval = onDecideApproval,
                            )
                        }
                    }
                }

                if (orbInList) {
                    item(key = "compact_orb_tight") {
                        AncillaOrbPanel(
                            callState = state.callState,
                            isCallActive = isCallActive,
                            isMuted = state.muted,
                            bargeInTick = state.bargeInTick,
                            speechLevelProvider = speechLevelProvider,
                            partialTranscript = "",
                            compact = true,
                            onOrbTap = {
                                when {
                                    state.callState == VoiceProtocol.CallState.SPEAKING -> onInterrupt()
                                    isCallActive -> onToggleCall()
                                    else -> runWithMicPermission { onToggleCall() }
                                }
                            },
                            onToggleMute = onToggleMute,
                            onInterrupt = onInterrupt,
                        )
                    }
                }

                if (state.utterances.isEmpty() && state.partialTranscript.isBlank() && state.streamingAssistantText.isBlank()) {
                    item(key = "empty_stage") {
                        VoiceEmptyStateCard(
                            assistantName = state.profile.name,
                            isOffline = state.connection.mode == ConnectionMode.OFFLINE,
                            onPromptTap = { prompt ->
                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                onSendText(prompt)
                            },
                        )
                    }
                }

                items(
                    items = state.utterances,
                    key = { "${it.id}-${it.turn}-${it.role}-${it.clientTurnId ?: ""}" },
                ) { utterance ->
                    TranscriptBubble(
                        utterance = utterance,
                        assistantName = state.profile.name,
                    )
                }

                if (state.partialTranscript.isNotBlank()) {
                    item(key = "live_user") {
                        TranscriptPreviewBubble(
                            role = "You · live",
                            text = state.partialTranscript,
                            isUser = true,
                        )
                    }
                }

                if (state.streamingAssistantText.isNotBlank()) {
                    item(key = "live_assistant") {
                        TranscriptPreviewBubble(
                            role = "${state.profile.name} · responding",
                            text = state.streamingAssistantText,
                            isUser = false,
                        )
                    }
                }
            }

            // Ergonomic Thumb-Zone Voice Dock + Text Composer
            Surface(
                color = MaterialTheme.colorScheme.surfaceContainer,
                shape = MaterialTheme.shapes.large,
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier
                    .fillMaxWidth()
                    .imePadding(),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Button(
                            onClick = {
                                if (isCallActive) {
                                    haptics.performHapticFeedback(HapticFeedbackType.ToggleOff)
                                    onToggleCall()
                                } else {
                                    haptics.performHapticFeedback(HapticFeedbackType.ToggleOn)
                                    runWithMicPermission { onToggleCall() }
                                }
                            },
                            colors = if (isCallActive) {
                                ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.error,
                                    contentColor = MaterialTheme.colorScheme.onError,
                                )
                            } else {
                                ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.primary,
                                    contentColor = MaterialTheme.colorScheme.onPrimary,
                                )
                            },
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            shape = MaterialTheme.shapes.medium,
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp),
                        ) {
                            Icon(
                                imageVector = if (isCallActive) Icons.Default.CallEnd else Icons.Default.Call,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = if (isCallActive) "End Call" else "Hands-Free",
                                maxLines = 1,
                                softWrap = false,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }

                        Button(
                            onClick = {
                                if (state.pttDown) {
                                    haptics.performHapticFeedback(HapticFeedbackType.GestureEnd)
                                    onPttChange(false)
                                } else {
                                    haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                    runWithMicPermission { onPttChange(true) }
                                }
                            },
                            colors = if (state.pttDown) {
                                ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.tertiary,
                                    contentColor = MaterialTheme.colorScheme.onTertiary,
                                )
                            } else {
                                ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.secondaryContainer,
                                    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                                )
                            },
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            shape = MaterialTheme.shapes.medium,
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Default.Mic,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = if (state.pttDown) "Release PTT" else "Push to Talk",
                                maxLines = 1,
                                softWrap = false,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        OutlinedTextField(
                            value = draftText,
                            onValueChange = { draftText = it },
                            placeholder = {
                                Text(
                                    text = "Ask ${state.profile.name}...",
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            },
                            singleLine = true,
                            shape = RoundedCornerShape(24.dp),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                            keyboardActions = KeyboardActions(
                                onSend = {
                                    if (draftText.isNotBlank()) {
                                        val toSend = draftText
                                        draftText = ""
                                        haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                        onSendText(toSend)
                                    }
                                },
                            ),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedContainerColor = MaterialTheme.colorScheme.surfaceContainerLowest,
                                unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainerLowest,
                                focusedBorderColor = MaterialTheme.colorScheme.primary,
                                unfocusedBorderColor = MaterialTheme.colorScheme.outlineVariant,
                            ),
                            modifier = Modifier.weight(1f),
                        )
                        FilledIconButton(
                            onClick = {
                                val toSend = draftText
                                draftText = ""
                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                onSendText(toSend)
                            },
                            enabled = draftText.isNotBlank(),
                            colors = IconButtonDefaults.filledIconButtonColors(
                                containerColor = MaterialTheme.colorScheme.primary,
                                contentColor = MaterialTheme.colorScheme.onPrimary,
                                disabledContainerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                                disabledContentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                            ),
                            modifier = Modifier
                                .minimumInteractiveComponentSize()
                                .size(48.dp),
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Filled.Send,
                                contentDescription = "Send message",
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun VoiceAttentionSections(
    state: CompanionUiState,
    onOpenModelManager: () -> Unit,
    onClearError: () -> Unit,
    onClearStatus: () -> Unit,
    onDecideApproval: (PendingApprovalItem, Boolean) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val extended = LocalAncillaExtendedColors.current

    // Required Offline Unprovisioned Banner (Preserves OfflineVoiceE2ETest contract)
    if (!state.modelSummary.isVoicePipelineReady && state.connection.mode == ConnectionMode.OFFLINE) {
        Surface(
            color = MaterialTheme.colorScheme.secondaryContainer,
            shape = MaterialTheme.shapes.medium,
            border = BorderStroke(1.dp, extended.amberWarning.copy(alpha = 0.45f)),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.WarningAmber,
                        contentDescription = null,
                        tint = extended.amberWarning,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = "Offline voice models not fully provisioned.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSecondaryContainer,
                    )
                }
                OutlinedButton(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        onOpenModelManager()
                    },
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Text("Model Manager", maxLines = 1, softWrap = false)
                }
            }
        }
    }

    AnimatedVisibility(
        visible = state.errorMessage != null,
        enter = fadeIn() + expandVertically(),
        exit = fadeOut() + shrinkVertically(),
    ) {
        state.errorMessage?.let { err ->
            Surface(
                color = MaterialTheme.colorScheme.errorContainer,
                shape = MaterialTheme.shapes.small,
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.5f)),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 12.dp, top = 6.dp, bottom = 6.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = err,
                        color = MaterialTheme.colorScheme.onErrorContainer,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(
                        onClick = onClearError,
                        modifier = Modifier
                            .minimumInteractiveComponentSize()
                            .size(36.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Default.Close,
                            contentDescription = "Dismiss error",
                            tint = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }
    }

    AnimatedVisibility(
        visible = !state.statusMessage.isNullOrBlank(),
        enter = fadeIn() + expandVertically(),
        exit = fadeOut() + shrinkVertically(),
    ) {
        state.statusMessage?.let { msg ->
            val isInterruptStatus = msg.startsWith("Interrupted", ignoreCase = true)
            Surface(
                color = if (isInterruptStatus) extended.amberContainer else MaterialTheme.colorScheme.surfaceContainerHigh,
                shape = MaterialTheme.shapes.extraSmall,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = msg,
                        style = MaterialTheme.typography.labelMedium,
                        color = if (isInterruptStatus) extended.onAmberContainer else MaterialTheme.colorScheme.primary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (isInterruptStatus) {
                        IconButton(
                            onClick = onClearStatus,
                            modifier = Modifier
                                .minimumInteractiveComponentSize()
                                .size(28.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Default.Close,
                                contentDescription = "Dismiss status",
                                tint = extended.onAmberContainer,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    // Pending remote desktop approvals (rendered immediately & visibly for ConnectedThreadE2ETest & PairwiseE2ETest)
    for (approval in state.pendingApprovals) {
        ApprovalCard(
            item = approval,
            onAllow = {
                haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                onDecideApproval(approval, true)
            },
            onDeny = {
                haptics.performHapticFeedback(HapticFeedbackType.Reject)
                onDecideApproval(approval, false)
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VoiceEmptyStateCard(
    assistantName: String,
    isOffline: Boolean,
    onPromptTap: (String) -> Unit,
) {
    val prompts = remember(isOffline) {
        if (isOffline) {
            listOf(
                "What do you remember?",
                "Plan my day",
            )
        } else {
            listOf(
                "What's on desktop?",
                "Plan my day",
            )
        }
    }

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.AutoAwesome,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = "Ready when you are",
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
            Text(
                text = if (isOffline) {
                    "$assistantName is running locally on your device. Speak or type below—conversations sync automatically when desktop reconnects."
                } else {
                    "Speak hands-free, hold Push-to-Talk, or send a message below to collaborate with $assistantName across desktop and mobile."
                },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (prompt in prompts) {
                    AssistChip(
                        onClick = { onPromptTap(prompt) },
                        label = { Text(prompt, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        colors = AssistChipDefaults.assistChipColors(
                            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                            labelColor = MaterialTheme.colorScheme.onSurface,
                        ),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    )
                }
            }
        }
    }
}

@Composable
private fun TranscriptBubble(
    utterance: UtteranceRecord,
    assistantName: String,
) {
    val extended = LocalAncillaExtendedColors.current
    val isUser = utterance.role == "user"
    val bubbleShape = if (isUser) {
        RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp, bottomStart = 20.dp, bottomEnd = 6.dp)
    } else {
        RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp, bottomStart = 6.dp, bottomEnd = 20.dp)
    }
    val containerColor = if (isUser) {
        MaterialTheme.colorScheme.primaryContainer
    } else {
        MaterialTheme.colorScheme.surfaceContainerLow
    }
    val textColor = if (isUser) {
        MaterialTheme.colorScheme.onPrimaryContainer
    } else {
        MaterialTheme.colorScheme.onSurface
    }
    val outerPadding = if (isUser) {
        Modifier.padding(start = 44.dp)
    } else {
        Modifier.padding(end = 32.dp)
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .then(outerPadding),
        contentAlignment = if (isUser) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Surface(
            color = containerColor,
            shape = bubbleShape,
            border = if (isUser) null else BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (!isUser) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .clip(CircleShape)
                                    .background(MaterialTheme.colorScheme.primary),
                            )
                        }
                        Text(
                            text = if (isUser) "You" else assistantName,
                            style = MaterialTheme.typography.labelMedium,
                            color = if (isUser) {
                                MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.85f)
                            } else {
                                MaterialTheme.colorScheme.primary
                            },
                        )
                    }
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (utterance.pendingSync) {
                            MicroBadge(
                                text = "Queued offline",
                                containerColor = extended.amberContainer,
                                contentColor = extended.onAmberContainer,
                            )
                        }
                        if (utterance.interrupted != 0) {
                            MicroBadge(
                                text = "Interrupted",
                                containerColor = MaterialTheme.colorScheme.errorContainer,
                                contentColor = MaterialTheme.colorScheme.onErrorContainer,
                            )
                        }
                        utterance.serverSeq?.let { seq ->
                            Text(
                                text = "#$seq",
                                style = AncillaTextStyles.numericMono,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                Text(
                    text = utterance.text,
                    style = MaterialTheme.typography.bodyLarge,
                    color = textColor,
                )

                val heard = utterance.heard?.trim().orEmpty()
                if (utterance.interrupted != 0 && heard.isNotEmpty() && heard != utterance.text.trim()) {
                    Text(
                        text = "Heard before interrupt: \"$heard\"",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

@Composable
private fun TranscriptPreviewBubble(
    role: String,
    text: String,
    isUser: Boolean,
) {
    val outerPadding = if (isUser) Modifier.padding(start = 44.dp) else Modifier.padding(end = 32.dp)
    Box(modifier = Modifier.fillMaxWidth().then(outerPadding)) {
        Surface(
            color = MaterialTheme.colorScheme.secondaryContainer,
            shape = MaterialTheme.shapes.medium,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.secondary.copy(alpha = 0.45f)),
            modifier = Modifier
                .fillMaxWidth()
                .animateContentSize(AncillaMotion.SpatialGentleSize),
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = role,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.secondary,
                )
                Text(
                    text = text,
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSecondaryContainer,
                )
            }
        }
    }
}

@Composable
private fun ApprovalCard(
    item: PendingApprovalItem,
    onAllow: () -> Unit,
    onDeny: () -> Unit,
) {
    val extended = LocalAncillaExtendedColors.current
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        shape = MaterialTheme.shapes.large,
        border = BorderStroke(1.5.dp, extended.amberWarning.copy(alpha = 0.65f)),
        modifier = Modifier
            .fillMaxWidth()
            .animateContentSize(AncillaMotion.SpatialGentleSize),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Shield,
                        contentDescription = null,
                        tint = extended.amberWarning,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "DESKTOP APPROVAL",
                        style = MaterialTheme.typography.labelSmall,
                        color = extended.amberWarning,
                    )
                }
                MicroBadge(
                    text = item.kind,
                    containerColor = MaterialTheme.colorScheme.secondaryContainer,
                    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                )
            }

            Text(
                text = item.title,
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )

            if (item.detail.isNotBlank()) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerLowest,
                    shape = MaterialTheme.shapes.small,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = item.detail,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(10.dp),
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedButton(
                    onClick = onDeny,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.7f)),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = MaterialTheme.colorScheme.error,
                    ),
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                ) {
                    Text(item.denyLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Button(
                    onClick = onAllow,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.primary,
                        contentColor = MaterialTheme.colorScheme.onPrimary,
                    ),
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                ) {
                    Text(item.allowLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
private fun MicroBadge(
    text: String,
    containerColor: androidx.compose.ui.graphics.Color,
    contentColor: androidx.compose.ui.graphics.Color,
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
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
        )
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF04060A, widthDp = 360, heightDp = 780)
@Composable
private fun VoiceCallEmptyPreview() {
    AncillaTheme {
        VoiceCallScreen(
            state = PreviewFixtures.pairedVoiceEmptyState,
            onToggleCall = {},
            onPttChange = {},
            onToggleMute = {},
            onInterrupt = {},
            onHandoffMode = {},
            onSendText = {},
            onDecideApproval = { _, _ -> },
            onOpenModelManager = {},
        )
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF04060A, widthDp = 360, heightDp = 780)
@PreviewFontScale
@Composable
private fun VoiceCallListeningTranscriptPreview() {
    AncillaTheme {
        VoiceCallScreen(
            state = PreviewFixtures.listeningWithTranscriptState,
            onToggleCall = {},
            onPttChange = {},
            onToggleMute = {},
            onInterrupt = {},
            onHandoffMode = {},
            onSendText = {},
            onDecideApproval = { _, _ -> },
            onOpenModelManager = {},
            speechLevelProvider = { 0.65f },
        )
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF04060A, widthDp = 360, heightDp = 780)
@Composable
private fun VoiceCallApprovalAndUnprovisionedPreview() {
    AncillaTheme {
        VoiceCallScreen(
            state = PreviewFixtures.approvalAndUnprovisionedState,
            onToggleCall = {},
            onPttChange = {},
            onToggleMute = {},
            onInterrupt = {},
            onHandoffMode = {},
            onSendText = {},
            onDecideApproval = { _, _ -> },
            onOpenModelManager = {},
        )
    }
}
