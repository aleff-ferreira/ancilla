package com.ancilla.companion.ui.call

import android.Manifest
import android.content.pm.PackageManager
import android.content.res.Configuration
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.filled.WarningAmber
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewFontScale
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.UtteranceRecord
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.voice.AudioSpectrumAnalyzer
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.AncillaHaloMark
import com.ancilla.companion.ui.components.AncillaOrbPanel
import com.ancilla.companion.ui.components.AncillaOrbToneMode
import com.ancilla.companion.ui.components.RollingDigits
import com.ancilla.companion.ui.components.SwapIcon
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.components.ancillaCardSurface
import com.ancilla.companion.ui.components.ancillaGlassPanel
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
import kotlin.math.max

internal enum class ComposerActionMode {
    SEND,
    STOP,
    BUSY,
}

internal data class PromptChevronStyle(
    val glyph: String,
    val backgroundColor: Color,
    val contentColor: Color,
    val borderColor: Color,
)

private val SHELL_PREFIX_REGEX = Regex("^!\\s*\\S")

internal fun isShellCommandPrefix(text: String): Boolean =
    SHELL_PREFIX_REGEX.containsMatchIn(text)

internal fun resolvePromptChevronStyle(
    isShellPrefix: Boolean,
    isOrchestratorLinked: Boolean,
    colors: AncillaExtendedColors,
): PromptChevronStyle = when {
    isShellPrefix -> PromptChevronStyle(
        glyph = "!",
        backgroundColor = colors.warnSoft.copy(alpha = colors.warnSoft.alpha * 0.85f),
        contentColor = colors.warnText,
        borderColor = colors.warnLine,
    )
    isOrchestratorLinked -> PromptChevronStyle(
        glyph = "›",
        backgroundColor = colors.cyberSoft.copy(alpha = colors.cyberSoft.alpha * 0.85f),
        contentColor = colors.cyberText,
        borderColor = colors.cyberLine,
    )
    else -> PromptChevronStyle(
        glyph = "›",
        backgroundColor = colors.brandSoft.copy(alpha = colors.brandSoft.alpha * 0.80f),
        contentColor = colors.brandText,
        borderColor = colors.brandLine,
    )
}

internal fun resolveLinkedOrchestratorRun(state: CompanionUiState): OrchestratorRunSummary? {
    val activeThreadMeta = state.conversations.firstOrNull { it.id == state.activeConversationId }
    val linkedSessionId = state.selectedSessionId?.takeIf { it.isNotBlank() }
        ?: activeThreadMeta?.museSession?.takeIf { it.isNotBlank() }
    return linkedSessionId?.let { sid ->
        state.orchestratorRuns.firstOrNull { it.sessionId.isNotBlank() && it.sessionId == sid && it.isLive }
    }
}

internal fun resolveComposerActionMode(
    draftText: String,
    callState: VoiceProtocol.CallState,
    streamingAssistantText: String,
): ComposerActionMode = when {
    draftText.isNotBlank() -> ComposerActionMode.SEND
    callState == VoiceProtocol.CallState.SPEAKING || streamingAssistantText.isNotBlank() -> ComposerActionMode.STOP
    callState == VoiceProtocol.CallState.THINKING -> ComposerActionMode.BUSY
    else -> ComposerActionMode.SEND
}

internal fun resolveComposerPlaceholder(
    assistantName: String,
    isComposerRunning: Boolean,
    isOrchestratorLinked: Boolean,
    connectionMode: ConnectionMode,
): String {
    val safeName = assistantName.ifBlank { "Ancilla" }
    return when {
        isComposerRunning -> "Queue a follow-up for $safeName..."
        isOrchestratorLinked -> "Message $safeName in orchestrated thread..."
        connectionMode == ConnectionMode.OFFLINE -> "Ask $safeName offline..."
        else -> "Ask $safeName or type a message..."
    }
}

internal fun clampOutgoingTurnText(rawText: String): String? {
    val trimmed = rawText.trim()
    if (trimmed.isEmpty()) return null
    if (trimmed.length <= VoiceProtocol.MAX_TEXT_CHARS) return trimmed
    val clamped = trimmed.take(VoiceProtocol.MAX_TEXT_CHARS)
    val safeClamped = if (clamped.isNotEmpty() && Character.isHighSurrogate(clamped.last())) {
        clamped.dropLast(1)
    } else {
        clamped
    }
    return safeClamped.ifEmpty { null }
}

internal fun shouldAcceptSubmission(
    candidate: String,
    lastSubmitted: String?,
    lastAtMs: Long,
    nowMs: Long,
): Boolean = candidate.isNotBlank() && !(candidate == lastSubmitted && (nowMs - lastAtMs) < 400L)

private fun truncateComposerModelLabel(raw: String, maxChars: Int = 18): String {
    val trimmed = raw.trim()
    if (trimmed.length <= maxChars) return trimmed
    var prefix = trimmed.take(maxChars - 1)
    if (prefix.isNotEmpty() && Character.isHighSurrogate(prefix.last())) {
        prefix = prefix.dropLast(1)
    }
    return prefix.trimEnd() + "…"
}

internal fun resolveVoiceComposerModelLabel(state: CompanionUiState): String =
    if (state.connection.mode != ConnectionMode.OFFLINE) {
        state.activeDesktopModel?.takeIf { it.isNotBlank() }?.let(::truncateComposerModelLabel)
            ?: state.voiceDiagnostics.activeLlmLabel.takeIf { it.isNotBlank() }?.let(::truncateComposerModelLabel)
            ?: "Models"
    } else {
        state.voiceDiagnostics.activeLlmLabel.takeIf { it.isNotBlank() }?.let(::truncateComposerModelLabel)
            ?: state.modelSummary.activeLlmId.takeIf { it.isNotBlank() }?.let(::truncateComposerModelLabel)
            ?: "Models"
    }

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
    speechBandsProvider: () -> FloatArray = { FloatArray(AudioSpectrumAnalyzer.BAND_COUNT) },
) {
    VoiceCallScreenContent(
        state = state,
        onToggleCall = onToggleCall,
        onPttChange = onPttChange,
        onToggleMute = onToggleMute,
        onInterrupt = onInterrupt,
        onHandoffMode = onHandoffMode,
        onSendText = onSendText,
        onDecideApproval = onDecideApproval,
        onOpenModelManager = onOpenModelManager,
        speechLevelProvider = speechLevelProvider,
        speechBandsProvider = speechBandsProvider,
        onClearError = onClearError,
        onClearStatus = onClearStatus,
        initialDraft = "",
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun VoiceCallScreenContent(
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
    initialDraft: String = "",
    speechBandsProvider: () -> FloatArray = { FloatArray(AudioSpectrumAnalyzer.BAND_COUNT) },
) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()
    var draftText by remember(initialDraft) { mutableStateOf(initialDraft) }
    var lastSubmittedText by remember { mutableStateOf<String?>(null) }
    var lastSubmittedAtMs by remember { mutableLongStateOf(0L) }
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
    val linkedLiveRun = resolveLinkedOrchestratorRun(state)

    val hasAttentionContent =
        (!state.modelSummary.isVoicePipelineReady && state.connection.mode == ConnectionMode.OFFLINE) ||
            state.errorMessage != null ||
            !state.statusMessage.isNullOrBlank() ||
            state.pendingApprovals.isNotEmpty()

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .ancillaCanvasGlow(isDark = colors.isDark, colors = colors),
    ) {
        val screenMaxWidth = maxWidth
        val fontScale = LocalDensity.current.fontScale
        val isTightHeight = maxHeight < 520.dp
        val maxAlertHeight = (maxHeight * 0.40f).coerceAtLeast(140.dp)
        val useCompactOrb = isTightHeight ||
            imeVisible ||
            fontScale >= 1.3f ||
            state.pendingApprovals.isNotEmpty() ||
            (state.utterances.isNotEmpty() && !isCallActive && state.partialTranscript.isBlank() && state.streamingAssistantText.isBlank()) ||
            state.utterances.size > 2
        val orbInList = isTightHeight || imeVisible || fontScale >= 1.3f
        val attentionInList = isTightHeight || fontScale >= 1.3f
        val leadingItemsCount =
            (if (attentionInList && hasAttentionContent) 1 else 0) +
                (if (orbInList) 1 else 0)

        LaunchedEffect(
            state.activeConversationId,
            state.utterances.size,
            state.partialTranscript.isNotBlank(),
            state.streamingAssistantText.isNotBlank(),
            leadingItemsCount,
            reducedMotion,
        ) {
            if (totalTranscriptItems > 0) {
                val targetIndex = leadingItemsCount + totalTranscriptItems - 1
                if (reducedMotion) {
                    listState.scrollToItem(targetIndex)
                } else {
                    listState.animateScrollToItem(targetIndex)
                }
            }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 14.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // Context & Handoff Header (FlowRow wraps Coexist/Transfer below title at 200% font scale)
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier
                        .widthIn(min = 140.dp, max = screenMaxWidth)
                        .padding(end = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        text = threadDisplayTitle,
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.fg,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        val diag = state.voiceDiagnostics
                        val latencyMs = state.endOfSpeechToFirstAudioMs
                            ?: if (state.connection.mode == ConnectionMode.OFFLINE) diag.offlineMedianMs else diag.connectedMedianMs
                        if (latencyMs != null) {
                            MicroBadge(
                                text = "${latencyMs}ms",
                                containerColor = colors.bgSunken,
                                contentColor = colors.brandText,
                                borderColor = colors.border,
                            )
                        }
                        if (diag.aecEnabled) {
                            MicroBadge(
                                text = "AEC",
                                containerColor = colors.okSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.okText,
                            )
                        }
                        state.activeDesktopModel?.takeIf { it.isNotBlank() && state.connection.mode != ConnectionMode.OFFLINE }?.let { model ->
                            MicroBadge(
                                text = truncateComposerModelLabel(model),
                                containerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.cyberText,
                            )
                        }
                        Text(
                            text = if (state.handoffMode == VoiceProtocol.HandoffMode.COEXIST) {
                                "Shared with desktop"
                            } else {
                                "Transfers desktop call"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.fgMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    val coexistSelected = state.handoffMode == VoiceProtocol.HandoffMode.COEXIST
                    FilterChip(
                        selected = coexistSelected,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                            onHandoffMode(VoiceProtocol.HandoffMode.COEXIST)
                        },
                        label = {
                            Text(
                                text = "Coexist",
                                maxLines = 2,
                            )
                        },
                        border = FilterChipDefaults.filterChipBorder(
                            enabled = true,
                            selected = coexistSelected,
                            borderColor = colors.borderStrong,
                            selectedBorderColor = colors.brandLine,
                        ),
                        colors = FilterChipDefaults.filterChipColors(
                            containerColor = colors.bgRaised,
                            labelColor = colors.fgMuted,
                            selectedContainerColor = colors.brandSoft.compositeOver(colors.bgRaised),
                            selectedLabelColor = colors.brandText,
                        ),
                        modifier = Modifier.heightIn(min = 48.dp),
                    )
                    val transferSelected = state.handoffMode == VoiceProtocol.HandoffMode.TRANSFER
                    FilterChip(
                        selected = transferSelected,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                            onHandoffMode(VoiceProtocol.HandoffMode.TRANSFER)
                        },
                        label = {
                            Text(
                                text = "Transfer",
                                maxLines = 2,
                            )
                        },
                        border = FilterChipDefaults.filterChipBorder(
                            enabled = true,
                            selected = transferSelected,
                            borderColor = colors.borderStrong,
                            selectedBorderColor = colors.cyberLine,
                        ),
                        colors = FilterChipDefaults.filterChipColors(
                            containerColor = colors.bgRaised,
                            labelColor = colors.fgMuted,
                            selectedContainerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
                            selectedLabelColor = colors.cyberText,
                        ),
                        modifier = Modifier.heightIn(min = 48.dp),
                    )
                }
            }

            if (!attentionInList && hasAttentionContent) {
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
                    speechBandsProvider = speechBandsProvider,
                    avatarConfig = state.profile.character.avatar,
                    partialTranscript = if (!useCompactOrb) state.partialTranscript else "",
                    compact = useCompactOrb,
                    hasError = state.errorMessage != null,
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
                    .fillMaxWidth()
                    .clipToBounds(),
                contentPadding = PaddingValues(vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (attentionInList && hasAttentionContent) {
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
                            speechBandsProvider = speechBandsProvider,
                            avatarConfig = state.profile.character.avatar,
                            partialTranscript = "",
                            compact = true,
                            hasError = state.errorMessage != null,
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

            // Sculpted Prompt Well & Infinite Perimeter Glow Composer (`v0.46.0`–`v0.48.3` parity)
            VoiceComposerDock(
                state = state,
                linkedLiveRun = linkedLiveRun,
                draftText = draftText,
                isCallActive = isCallActive,
                maxContainerWidth = screenMaxWidth,
                reducedMotion = reducedMotion,
                colors = colors,
                onDraftChange = { draftText = it },
                onSubmitText = { raw ->
                    val clamped = clampOutgoingTurnText(raw) ?: return@VoiceComposerDock
                    val now = System.currentTimeMillis()
                    if (!shouldAcceptSubmission(clamped, lastSubmittedText, lastSubmittedAtMs, now)) {
                        return@VoiceComposerDock
                    }
                    lastSubmittedText = clamped
                    lastSubmittedAtMs = now
                    draftText = ""
                    haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                    onSendText(clamped)
                },
                onInterrupt = {
                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                    onInterrupt()
                },
                onToggleCall = {
                    if (isCallActive) {
                        haptics.performHapticFeedback(HapticFeedbackType.ToggleOff)
                        onToggleCall()
                    } else {
                        haptics.performHapticFeedback(HapticFeedbackType.ToggleOn)
                        runWithMicPermission { onToggleCall() }
                    }
                },
                onPttChange = { pressed ->
                    if (pressed) {
                        haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                        runWithMicPermission { onPttChange(true) }
                    } else {
                        haptics.performHapticFeedback(HapticFeedbackType.GestureEnd)
                        onPttChange(false)
                    }
                },
                onOpenModelManager = {
                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                    onOpenModelManager()
                },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VoiceComposerDock(
    state: CompanionUiState,
    linkedLiveRun: OrchestratorRunSummary?,
    draftText: String,
    isCallActive: Boolean,
    maxContainerWidth: Dp,
    reducedMotion: Boolean,
    colors: AncillaExtendedColors,
    onDraftChange: (String) -> Unit,
    onSubmitText: (String) -> Unit,
    onInterrupt: () -> Unit,
    onToggleCall: () -> Unit,
    onPttChange: (Boolean) -> Unit,
    onOpenModelManager: () -> Unit,
) {
    val fontScale = LocalDensity.current.fontScale
    val focusRequester = remember { FocusRequester() }
    var isWellFocused by remember { mutableStateOf(false) }

    val isOrchestratorLinked = linkedLiveRun != null
    val isComposerRunning = state.callState == VoiceProtocol.CallState.THINKING ||
        state.callState == VoiceProtocol.CallState.SPEAKING ||
        state.streamingAssistantText.isNotBlank()
    val isShellPrefix = isShellCommandPrefix(draftText)
    val actionMode = resolveComposerActionMode(
        draftText = draftText,
        callState = state.callState,
        streamingAssistantText = state.streamingAssistantText,
    )

    val vesselBorderColor by animateColorAsState(
        targetValue = when {
            isWellFocused && isOrchestratorLinked -> lerp(colors.cyber, colors.brand, 0.24f)
            isWellFocused -> lerp(colors.brand, colors.cyber, 0.24f)
            isOrchestratorLinked -> colors.cyber.copy(alpha = 0.44f)
            else -> lerp(colors.borderStrong, colors.brandLine, 0.08f)
        },
        animationSpec = if (reducedMotion) snap() else tween(180, easing = AncillaMotion.EaseOut),
        label = "composer_vessel_border",
    )

    val wellBorderColor by animateColorAsState(
        targetValue = when {
            isWellFocused && isOrchestratorLinked -> lerp(colors.cyber, colors.brand, 0.22f)
            isWellFocused -> lerp(colors.brand, colors.cyber, 0.28f)
            isOrchestratorLinked -> lerp(colors.borderStrong, colors.cyber, 0.34f)
            else -> lerp(colors.borderStrong, colors.brand, if (colors.isDark) 0.26f else 0.22f)
        },
        animationSpec = if (reducedMotion) snap() else tween(180, easing = AncillaMotion.EaseOut),
        label = "prompt_well_border",
    )

    val chevronNudgeDp by animateDpAsState(
        targetValue = if (isWellFocused && !reducedMotion) 1.dp else 0.dp,
        animationSpec = if (reducedMotion) snap() else tween(180, easing = AncillaMotion.EaseOut),
        label = "chevron_focus_nudge",
    )

    val outerFocusColor = (if (isOrchestratorLinked) colors.cyber else colors.brand).copy(alpha = 0.14f)
    val diag = state.voiceDiagnostics
    val latencyMs = state.endOfSpeechToFirstAudioMs
        ?: if (state.connection.mode == ConnectionMode.OFFLINE) diag.offlineMedianMs else diag.connectedMedianMs
    val modelLabel = resolveVoiceComposerModelLabel(state)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .imePadding()
            .then(
                if (isWellFocused) {
                    Modifier
                        .border(
                            width = 3.dp,
                            color = outerFocusColor,
                            shape = RoundedCornerShape(AncillaRadii.composerOuter + 3.dp),
                        )
                        .padding(1.dp)
                } else {
                    Modifier
                },
            ),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .ancillaOrbitBorder(
                    active = isComposerRunning,
                    cornerRadius = AncillaRadii.composerOuter,
                    durationMillis = AncillaMotion.DurOrbitComposerMs,
                    colors = colors,
                )
                .ancillaCardSurface(
                    cornerRadius = AncillaRadii.composerOuter,
                    containerColor = colors.bgRaised.copy(alpha = 0.97f),
                    borderColor = if (isComposerRunning) Color.Transparent else vesselBorderColor,
                    specularHighlight = true,
                    colors = colors,
                ),
        ) {
            if (linkedLiveRun != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .drawBehind {
                            drawRect(color = lerp(colors.bgRaised, colors.bgSunken, 0.84f))
                            drawRect(
                                brush = Brush.radialGradient(
                                    colors = listOf(colors.cyber.copy(alpha = 0.08f), Color.Transparent),
                                    center = Offset(size.width * 0.2f, size.height * 0.5f),
                                    radius = max(size.width * 0.55f, 1f),
                                ),
                            )
                        }
                        .padding(horizontal = 14.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    AncillaHaloMark(
                        size = 15.dp,
                        animated = true,
                        toneMode = AncillaOrbToneMode.CYBER,
                    )
                    Text(
                        text = "Orchestrator · LIVE W${linkedLiveRun.wave}/${linkedLiveRun.maxWaves}",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.cyberText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                HorizontalDivider(color = colors.border.copy(alpha = colors.border.alpha * 0.50f))
            }

            if (isShellPrefix) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 14.dp, end = 14.dp, top = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Terminal,
                        contentDescription = null,
                        tint = colors.warnText,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "Shell prefix forwarded to desktop session",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            // Inset 13.dp Sculpted Prompt Well
            val wellShape = RoundedCornerShape(AncillaRadii.promptWell)
            val wellHaloShape = RoundedCornerShape(AncillaRadii.promptWell + 2.dp)
            val wellHaloColor = (if (isOrchestratorLinked) colors.cyber else colors.brand)
                .copy(alpha = if (isOrchestratorLinked) 0.14f else 0.12f)
            val wellInteractionSource = remember { MutableInteractionSource() }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 10.dp, end = 10.dp, top = 10.dp, bottom = 8.dp)
                    .then(
                        if (isWellFocused) {
                            Modifier.border(width = 3.dp, color = wellHaloColor, shape = wellHaloShape)
                        } else {
                            Modifier
                        },
                    ),
            ) {
                Box(
                    contentAlignment = Alignment.TopStart,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clip(wellShape)
                        .border(width = 1.dp, color = wellBorderColor, shape = wellShape)
                        .drawBehind {
                            if (colors.isDark) {
                                drawRect(
                                    brush = Brush.verticalGradient(
                                        colors = listOf(
                                            lerp(colors.bgRaised, colors.bgSunken, 0.78f),
                                            lerp(colors.bgRaised, colors.bgSunken, 0.62f),
                                        ),
                                    ),
                                )
                                val washColor = if (isOrchestratorLinked) colors.cyber else colors.brand
                                val washAlpha = if (isOrchestratorLinked) 0.09f else 0.07f
                                drawRect(
                                    brush = Brush.radialGradient(
                                        colors = listOf(washColor.copy(alpha = washAlpha), Color.Transparent),
                                        center = Offset(size.width * 0.08f, 0f),
                                        radius = max(size.width * 0.60f, size.height * 1.2f).coerceAtLeast(1f),
                                    ),
                                )
                                val bottomStroke = 0.75.dp.toPx()
                                drawLine(
                                    color = Color.White.copy(alpha = 0.04f),
                                    start = Offset(0f, size.height - bottomStroke * 0.5f),
                                    end = Offset(size.width, size.height - bottomStroke * 0.5f),
                                    strokeWidth = bottomStroke,
                                )
                            } else {
                                drawRect(color = lerp(colors.bgRaised, colors.bgSunken, 0.04f))
                                if (isWellFocused || isOrchestratorLinked) {
                                    val washColor = if (isOrchestratorLinked) colors.cyber else colors.brand
                                    drawRect(
                                        brush = Brush.radialGradient(
                                            colors = listOf(washColor.copy(alpha = 0.05f), Color.Transparent),
                                            center = Offset(size.width * 0.08f, 0f),
                                            radius = max(size.width * 0.60f, size.height * 1.2f).coerceAtLeast(1f),
                                        ),
                                    )
                                }
                            }
                        }
                        .semantics { contentDescription = "Message input" }
                        .clickable(
                            interactionSource = wellInteractionSource,
                            indication = null,
                            onClick = { focusRequester.requestFocus() },
                        ),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                    val chevronShape = RoundedCornerShape(6.dp)
                    val chevronStyle = resolvePromptChevronStyle(
                        isShellPrefix = isShellPrefix,
                        isOrchestratorLinked = isOrchestratorLinked,
                        colors = colors,
                    )
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .padding(top = 2.dp)
                            .offset { IntOffset(chevronNudgeDp.roundToPx(), 0) }
                            .size(20.dp)
                            .clip(chevronShape)
                            .background(chevronStyle.backgroundColor, chevronShape)
                            .then(
                                if (isWellFocused) {
                                    Modifier.border(1.dp, chevronStyle.borderColor, chevronShape)
                                } else {
                                    Modifier
                                },
                            ),
                    ) {
                        Text(
                            text = chevronStyle.glyph,
                            style = AncillaTextStyles.numericMono.copy(
                                fontSize = 13.sp,
                                lineHeight = 16.sp,
                                fontWeight = FontWeight.SemiBold,
                            ),
                            color = chevronStyle.contentColor,
                        )
                    }

                    val placeholderText = resolveComposerPlaceholder(
                        assistantName = state.profile.name,
                        isComposerRunning = isComposerRunning,
                        isOrchestratorLinked = isOrchestratorLinked,
                        connectionMode = state.connection.mode,
                    )
                    BasicTextField(
                        value = draftText,
                        onValueChange = onDraftChange,
                        textStyle = AncillaTextStyles.promptInput.copy(color = colors.fg),
                        cursorBrush = SolidColor(if (isOrchestratorLinked) colors.cyber else colors.brand),
                        singleLine = false,
                        minLines = 1,
                        maxLines = 5,
                        keyboardOptions = KeyboardOptions(
                            imeAction = ImeAction.Send,
                            capitalization = KeyboardCapitalization.Sentences,
                        ),
                        keyboardActions = KeyboardActions(
                            onSend = { onSubmitText(draftText) },
                        ),
                        modifier = Modifier
                            .weight(1f)
                            .focusRequester(focusRequester)
                            .onFocusChanged { isWellFocused = it.isFocused }
                            .onPreviewKeyEvent { keyEvent ->
                                if (
                                    keyEvent.type == KeyEventType.KeyDown &&
                                    keyEvent.key == Key.Enter &&
                                    !keyEvent.isShiftPressed
                                ) {
                                    onSubmitText(draftText)
                                    true
                                } else {
                                    false
                                }
                            },
                        decorationBox = { innerTextField ->
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 24.dp),
                                contentAlignment = Alignment.CenterStart,
                            ) {
                                if (draftText.isEmpty()) {
                                    Text(
                                        text = placeholderText,
                                        style = AncillaTextStyles.promptInput,
                                        color = lerp(colors.fgSubtle, colors.fg, 0.35f),
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                innerTextField()
                            }
                        },
                    )
                    }
                }
            }

            HorizontalDivider(color = colors.border.copy(alpha = colors.border.alpha * 0.50f))

            // Integrated Bottom Toolbar + Ergonomic Voice Action Strip
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.bgSunken.copy(alpha = 0.32f))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FlowRow(
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        // Model chip inside >= 48dp accessible touch box
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(AncillaRadii.chip))
                                .semantics { contentDescription = "Model manager: $modelLabel" }
                                .clickable(role = Role.Button, onClick = onOpenModelManager),
                        ) {
                            Surface(
                                color = colors.bgRaised,
                                shape = RoundedCornerShape(AncillaRadii.chip),
                                border = BorderStroke(1.dp, colors.borderStrong),
                            ) {
                                Text(
                                    text = modelLabel,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.fg,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                                )
                            }
                        }

                        if (diag.aecEnabled) {
                            MicroBadge(
                                text = "AEC",
                                containerColor = colors.okSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.okText,
                            )
                        }

                        val routeLabel = when (state.connection.mode) {
                            ConnectionMode.OFFLINE -> "Offline"
                            ConnectionMode.LAN -> "LAN"
                            ConnectionMode.REMOTE -> "Remote"
                            ConnectionMode.CONNECTING -> "Connecting"
                        }
                        MicroBadge(
                            text = routeLabel,
                            containerColor = colors.bgRaised,
                            contentColor = colors.fgMuted,
                            borderColor = colors.border,
                        )
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (latencyMs != null) {
                            RollingDigits(
                                value = "${latencyMs}ms",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgSubtle,
                            )
                        }

                        val actionEnabled = when (actionMode) {
                            ComposerActionMode.SEND -> draftText.isNotBlank()
                            ComposerActionMode.STOP -> true
                            ComposerActionMode.BUSY -> false
                        }
                        val actionContentDesc = when (actionMode) {
                            ComposerActionMode.STOP -> "Stop reply"
                            ComposerActionMode.BUSY -> "Thinking"
                            ComposerActionMode.SEND -> if (isShellPrefix) "Run command" else "Send message"
                        }
                        val triggerBrush: Brush = when (actionMode) {
                            ComposerActionMode.STOP -> SolidColor(colors.bgInverse)
                            ComposerActionMode.BUSY -> SolidColor(colors.cyberSoft.compositeOver(colors.bgRaised))
                            ComposerActionMode.SEND -> when {
                                !actionEnabled -> SolidColor(colors.bgActive)
                                isOrchestratorLinked -> Brush.linearGradient(listOf(colors.brand, colors.cyber))
                                else -> SolidColor(colors.brand)
                            }
                        }
                        val triggerBorder = when (actionMode) {
                            ComposerActionMode.SEND -> if (!actionEnabled) colors.border else null
                            ComposerActionMode.BUSY -> colors.cyberLine
                            ComposerActionMode.STOP -> null
                        }

                        // 34.dp visual circle centered in a 48.dp x 48.dp touch target
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .size(48.dp)
                                .clip(CircleShape)
                                .semantics { contentDescription = actionContentDesc }
                                .clickable(
                                    enabled = actionEnabled,
                                    role = Role.Button,
                                    onClick = {
                                        when (actionMode) {
                                            ComposerActionMode.SEND -> onSubmitText(draftText)
                                            ComposerActionMode.STOP -> onInterrupt()
                                            ComposerActionMode.BUSY -> Unit
                                        }
                                    },
                                ),
                        ) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .background(triggerBrush, CircleShape)
                                    .then(
                                        if (triggerBorder != null) {
                                            Modifier.border(1.dp, triggerBorder, CircleShape)
                                        } else {
                                            Modifier
                                        },
                                    ),
                            ) {
                                SwapIcon(targetState = actionMode) { mode ->
                                    when (mode) {
                                        ComposerActionMode.BUSY -> CircularProgressIndicator(
                                            strokeWidth = 2.dp,
                                            color = colors.cyberText,
                                            modifier = Modifier.size(14.dp),
                                        )
                                        ComposerActionMode.STOP -> Icon(
                                            imageVector = Icons.Default.Stop,
                                            contentDescription = null,
                                            tint = colors.fgInverse,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        ComposerActionMode.SEND -> Icon(
                                            imageVector = Icons.Default.ArrowUpward,
                                            contentDescription = null,
                                            tint = if (actionEnabled) colors.brandFg else colors.fgSubtle,
                                            modifier = Modifier.size(17.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                val stackVoiceButtons = fontScale >= 1.5f || maxContainerWidth < 340.dp
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    maxItemsInEachRow = if (stackVoiceButtons) 1 else 2,
                ) {
                    Button(
                        onClick = onToggleCall,
                        colors = if (isCallActive) {
                            ButtonDefaults.buttonColors(
                                containerColor = colors.danger,
                                contentColor = MaterialTheme.colorScheme.onError,
                            )
                        } else {
                            ButtonDefaults.buttonColors(
                                containerColor = colors.brand,
                                contentColor = colors.brandFg,
                            )
                        },
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        shape = RoundedCornerShape(14.dp),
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
                            maxLines = 2,
                            textAlign = TextAlign.Center,
                        )
                    }

                    Button(
                        onClick = { onPttChange(!state.pttDown) },
                        colors = if (state.pttDown) {
                            ButtonDefaults.buttonColors(
                                containerColor = colors.brand,
                                contentColor = colors.brandFg,
                            )
                        } else {
                            ButtonDefaults.buttonColors(
                                containerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.cyberText,
                            )
                        },
                        border = if (state.pttDown) null else BorderStroke(1.dp, colors.cyberLine),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        shape = RoundedCornerShape(14.dp),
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
                            maxLines = 2,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VoiceAttentionSections(
    state: CompanionUiState,
    onOpenModelManager: () -> Unit,
    onClearError: () -> Unit,
    onClearStatus: () -> Unit,
    onDecideApproval: (PendingApprovalItem, Boolean) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()

    // Required Offline Unprovisioned Banner (Preserves OfflineVoiceE2ETest contract)
    if (!state.modelSummary.isVoicePipelineReady && state.connection.mode == ConnectionMode.OFFLINE) {
        Surface(
            color = colors.bgRaised,
            shape = RoundedCornerShape(AncillaRadii.runCard),
            border = BorderStroke(1.dp, colors.warnLine),
            modifier = Modifier.fillMaxWidth(),
        ) {
            FlowRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier.widthIn(min = 160.dp, max = 260.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.WarningAmber,
                        contentDescription = null,
                        tint = colors.warn,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = "Offline voice models not fully provisioned.",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fg,
                    )
                }
                OutlinedButton(
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        onOpenModelManager()
                    },
                    border = BorderStroke(1.dp, colors.borderStrong),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = colors.brandText,
                    ),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Model Manager", maxLines = 2, textAlign = TextAlign.Center)
                }
            }
        }
    }

    AnimatedVisibility(
        visible = state.errorMessage != null,
        enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
        exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
    ) {
        state.errorMessage?.let { err ->
            Surface(
                color = colors.dangerSoft.compositeOver(colors.bgRaised),
                shape = RoundedCornerShape(12.dp),
                border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.5f)),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 12.dp, top = 4.dp, bottom = 4.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = err,
                        color = colors.dangerText,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(
                        onClick = onClearError,
                        modifier = Modifier.size(48.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Default.Close,
                            contentDescription = "Dismiss error",
                            tint = colors.dangerText,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }
    }

    AnimatedVisibility(
        visible = !state.statusMessage.isNullOrBlank(),
        enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
        exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
    ) {
        state.statusMessage?.let { msg ->
            val isInterruptStatus = msg.startsWith("Interrupted", ignoreCase = true)
            Surface(
                color = if (isInterruptStatus) colors.warnSoft.compositeOver(colors.bgRaised) else colors.bgSunken,
                shape = RoundedCornerShape(AncillaRadii.chip),
                border = if (isInterruptStatus) BorderStroke(1.dp, colors.warnLine) else BorderStroke(1.dp, colors.border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = msg,
                        style = MaterialTheme.typography.labelMedium,
                        color = if (isInterruptStatus) colors.warnText else colors.brandText,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f)
                            .padding(vertical = 4.dp),
                    )
                    if (isInterruptStatus) {
                        IconButton(
                            onClick = onClearStatus,
                            modifier = Modifier.size(48.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Default.Close,
                                contentDescription = "Dismiss status",
                                tint = colors.warnText,
                                modifier = Modifier.size(15.dp),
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
    val colors = LocalAncillaColors.current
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
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.AutoAwesome,
                    contentDescription = null,
                    tint = colors.brand,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = "Ready when you are",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.fg,
                )
            }
            Text(
                text = if (isOffline) {
                    "$assistantName is running locally on your device. Speak or type below—conversations sync automatically when desktop reconnects."
                } else {
                    "Speak hands-free, hold Push-to-Talk, or send a message below to collaborate with $assistantName across desktop and mobile."
                },
                style = MaterialTheme.typography.bodyMedium,
                color = colors.fgMuted,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (prompt in prompts) {
                    AssistChip(
                        onClick = { onPromptTap(prompt) },
                        label = { Text(prompt, maxLines = 2) },
                        colors = AssistChipDefaults.assistChipColors(
                            containerColor = colors.bgSunken,
                            labelColor = colors.fg,
                        ),
                        border = BorderStroke(1.dp, colors.borderStrong),
                        modifier = Modifier.heightIn(min = 48.dp),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TranscriptBubble(
    utterance: UtteranceRecord,
    assistantName: String,
) {
    val colors = LocalAncillaColors.current
    val isUser = utterance.role == "user"
    val bubbleShape = if (isUser) {
        RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp, bottomStart = 20.dp, bottomEnd = 6.dp)
    } else {
        RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp, bottomStart = 6.dp, bottomEnd = 20.dp)
    }
    val containerColor = if (isUser) {
        colors.brandSoft.compositeOver(colors.bgRaised)
    } else {
        colors.bgRaised
    }
    val borderColor = if (isUser) colors.brandLine else colors.border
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
            border = BorderStroke(1.dp, borderColor),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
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
                                    .background(colors.brand),
                            )
                        }
                        Text(
                            text = if (isUser) "You" else assistantName,
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.brandText,
                        )
                    }
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (utterance.pendingSync) {
                            MicroBadge(
                                text = "Queued offline",
                                containerColor = colors.warnSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.warnText,
                            )
                        }
                        if (utterance.interrupted != 0) {
                            MicroBadge(
                                text = "Interrupted",
                                containerColor = colors.dangerSoft.compositeOver(colors.bgRaised),
                                contentColor = colors.dangerText,
                            )
                        }
                        utterance.serverSeq?.let { seq ->
                            Text(
                                text = "#$seq",
                                style = AncillaTextStyles.numericMono,
                                color = colors.fgSubtle,
                            )
                        }
                    }
                }

                Text(
                    text = utterance.text,
                    style = MaterialTheme.typography.bodyLarge,
                    color = colors.fg,
                )

                val heard = utterance.heard?.trim().orEmpty()
                if (utterance.interrupted != 0 && heard.isNotEmpty() && heard != utterance.text.trim()) {
                    Text(
                        text = "Heard before interrupt: \"$heard\"",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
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
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()
    val outerPadding = if (isUser) Modifier.padding(start = 44.dp) else Modifier.padding(end = 32.dp)
    Box(modifier = Modifier.fillMaxWidth().then(outerPadding)) {
        Surface(
            color = colors.cyberSoft.compositeOver(colors.bgRaised),
            shape = RoundedCornerShape(AncillaRadii.runCard),
            border = BorderStroke(1.dp, colors.cyberLine),
            modifier = Modifier
                .fillMaxWidth()
                .let { if (reducedMotion) it else it.animateContentSize(AncillaMotion.SpatialGentleSize) },
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = role,
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.cyberText,
                )
                Text(
                    text = text,
                    style = MaterialTheme.typography.bodyLarge,
                    color = colors.fg,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ApprovalCard(
    item: PendingApprovalItem,
    onAllow: () -> Unit,
    onDeny: () -> Unit,
) {
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()
    val fontScale = LocalDensity.current.fontScale

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaCardSurface(
                cornerRadius = AncillaRadii.runCard,
                containerColor = colors.bgRaised,
                borderColor = colors.warnLine,
                colors = colors,
            )
            .let { if (reducedMotion) it else it.animateContentSize(AncillaMotion.SpatialGentleSize) },
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Shield,
                        contentDescription = null,
                        tint = colors.warn,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "DESKTOP APPROVAL",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.warnText,
                    )
                }
                MicroBadge(
                    text = item.kind,
                    containerColor = colors.cyberSoft.compositeOver(colors.bgRaised),
                    contentColor = colors.cyberText,
                )
            }

            Text(
                text = item.title,
                style = MaterialTheme.typography.titleMedium,
                color = colors.fg,
            )

            if (item.detail.isNotBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .ancillaSunkenSurface(
                            cornerRadius = 10.dp,
                            colors = colors,
                        ),
                ) {
                    Text(
                        text = item.detail,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                        modifier = Modifier.padding(10.dp),
                    )
                }
            }

            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                maxItemsInEachRow = if (fontScale >= 1.5f) 1 else 2,
            ) {
                OutlinedButton(
                    onClick = onDeny,
                    border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.65f)),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = colors.dangerText,
                    ),
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                ) {
                    Text(
                        text = item.denyLabel,
                        maxLines = 2,
                        textAlign = TextAlign.Center,
                    )
                }
                Button(
                    onClick = onAllow,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.brand,
                        contentColor = colors.brandFg,
                    ),
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                ) {
                    Text(
                        text = item.allowLabel,
                        maxLines = 2,
                        textAlign = TextAlign.Center,
                    )
                }
            }
        }
    }
}

@Composable
private fun MicroBadge(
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
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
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
private fun VoiceCallEmptyPreview() {
    AncillaTheme(darkTheme = true) {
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun VoiceCallEmptyLightPreview() {
    AncillaTheme(darkTheme = false) {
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@PreviewFontScale
@Composable
private fun VoiceCallListeningTranscriptPreview() {
    AncillaTheme(darkTheme = true) {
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun VoiceCallApprovalAndUnprovisionedPreview() {
    AncillaTheme(darkTheme = true) {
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun VoiceCallComposerRunningOrchestratorPreview() {
    val runningOrchestratedState = PreviewFixtures.listeningWithTranscriptState.copy(
        callState = VoiceProtocol.CallState.SPEAKING,
        streamingAssistantText = "Coordinating verification across Forge and Verifier...",
        selectedSessionId = "sess_1",
        orchestratorRuns = PreviewFixtures.sampleOrchestratorRuns,
        activeDesktopModel = "gemini-2.5-pro",
    )
    AncillaTheme(darkTheme = true) {
        VoiceCallScreen(
            state = runningOrchestratedState,
            onToggleCall = {},
            onPttChange = {},
            onToggleMute = {},
            onInterrupt = {},
            onHandoffMode = {},
            onSendText = {},
            onDecideApproval = { _, _ -> },
            onOpenModelManager = {},
            speechLevelProvider = { 0.78f },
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
private fun VoiceCallComposerShellPrefixPreview() {
    AncillaTheme(darkTheme = true) {
        VoiceCallScreenContent(
            state = PreviewFixtures.pairedVoiceEmptyState,
            onToggleCall = {},
            onPttChange = {},
            onToggleMute = {},
            onInterrupt = {},
            onHandoffMode = {},
            onSendText = {},
            onDecideApproval = { _, _ -> },
            onOpenModelManager = {},
            initialDraft = "!git status",
        )
    }
}
