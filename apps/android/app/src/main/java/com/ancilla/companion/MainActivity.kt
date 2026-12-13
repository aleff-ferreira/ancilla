package com.ancilla.companion

import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionContainer
import com.ancilla.companion.ui.CompanionTab
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.call.VoiceCallScreen
import com.ancilla.companion.ui.components.AncillaHaloMark
import com.ancilla.companion.ui.pairing.PairingScreen
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.runs.RunsScreen
import com.ancilla.companion.ui.settings.SettingsScreen
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaPalette
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaExtendedColors
import com.ancilla.companion.ui.threads.ThreadsScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
        )
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        val app = application as AncillaApp
        setContent {
            val view = LocalView.current
            if (!view.isInEditMode) {
                SideEffect {
                    val controller = WindowCompat.getInsetsController(window, view)
                    controller.isAppearanceLightStatusBars = false
                    controller.isAppearanceLightNavigationBars = false
                }
            }

            val readyContainer by produceState<CompanionContainer?>(initialValue = app.peekContainerOrNull()) {
                if (value == null) {
                    value = withContext(Dispatchers.IO) { app.container }
                }
            }

            val container = readyContainer
            if (container == null) {
                AncillaTheme {
                    AncillaLoadingSplash()
                }
            } else {
                AncillaCompanionRoot(container = container)
            }
        }
    }
}

@Composable
private fun AncillaLoadingSplash() {
    Surface(
        color = MaterialTheme.colorScheme.background,
        modifier = Modifier.fillMaxSize(),
    ) {
        Column(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            AncillaHaloMark(size = 76.dp)
            Spacer(modifier = Modifier.size(16.dp))
            Text(
                text = "Waking Ancilla...",
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
fun AncillaCompanionRoot(container: CompanionContainer) {
    val state by container.uiState.collectAsState()
    val speechLevel by container.speechLevel.collectAsState()

    AncillaTheme(
        avatarHue = state.profile.character.avatar.hue,
        avatarGlow = state.profile.character.avatar.glow,
    ) {
        if (!state.isHydrated) {
            AncillaLoadingSplash()
            return@AncillaTheme
        }

        if (!state.isPaired) {
            PairingScreen(
                busy = state.pairingBusy,
                errorMessage = state.errorMessage,
                onPairQrJson = { json, name -> container.pairWithQrJson(json, name) },
                onPairManual = { url, code, pin, name -> container.pairManually(url, code, pin, name) },
            )
            return@AncillaTheme
        }

        AncillaCompanionScaffold(
            state = state,
            speechLevelProvider = { speechLevel },
            onReconnectSync = { container.reconnectAndSync() },
            onSelectTab = { tab -> container.selectTab(tab) },
            onToggleCall = { container.toggleVoiceCall() },
            onPttChange = { down -> container.setPushToTalk(down) },
            onToggleMute = { container.toggleMute() },
            onInterrupt = { container.interruptPlayback() },
            onHandoffMode = { mode -> container.setHandoffMode(mode) },
            onSendText = { txt -> container.sendUserTextTurn(txt) },
            onDecideApproval = { item, allow -> container.decideApproval(item, allow) },
            onClearError = { container.clearError() },
            onClearStatus = { container.clearStatus() },
            onSelectConversation = { id -> container.selectConversation(id) },
            onNewConversation = { container.createNewConversation() },
            onSelectSession = { sid -> container.selectSession(sid) },
            onPreviewContext = { q -> container.previewLocalContext(q) },
            onClearPreview = { container.clearContextPreview() },
            onDownloadRecommendedModels = { container.downloadRecommendedModels() },
            onDownloadModel = { spec -> container.downloadModel(spec) },
            onCancelDownload = { id -> container.cancelModelDownload(id) },
            onDeleteModel = { spec -> container.deleteModel(spec) },
            onSelectLlm = { id -> container.selectActiveLlm(id) },
            onSelectAsr = { id -> container.selectActiveAsr(id) },
            onUnpair = { container.unpair() },
            onRefreshRuns = { container.refreshOrchestratorRuns() },
            onRefreshProviders = { container.refreshProviders() },
            onRefreshFleet = { container.refreshFleet(force = true) },
            onToggleAutoReconnect = { enabled -> container.setAutoReconnectEnabled(enabled) },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun AncillaCompanionScaffold(
    state: CompanionUiState,
    speechLevelProvider: () -> Float,
    onReconnectSync: () -> Unit,
    onSelectTab: (CompanionTab) -> Unit,
    onToggleCall: () -> Unit,
    onPttChange: (Boolean) -> Unit,
    onToggleMute: () -> Unit,
    onInterrupt: () -> Unit,
    onHandoffMode: (VoiceProtocol.HandoffMode) -> Unit,
    onSendText: (String) -> Unit,
    onDecideApproval: (PendingApprovalItem, Boolean) -> Unit,
    onClearError: () -> Unit,
    onClearStatus: () -> Unit,
    onSelectConversation: (String) -> Unit,
    onNewConversation: () -> Unit,
    onSelectSession: (String) -> Unit,
    onPreviewContext: (String) -> Unit,
    onClearPreview: () -> Unit,
    onDownloadRecommendedModels: () -> Unit,
    onDownloadModel: (ModelArtifactSpec) -> Unit,
    onCancelDownload: (String) -> Unit,
    onDeleteModel: (ModelArtifactSpec) -> Unit,
    onSelectLlm: (String) -> Unit,
    onSelectAsr: (String) -> Unit,
    onUnpair: () -> Unit,
    onRefreshRuns: () -> Unit = {},
    onRefreshProviders: () -> Unit = {},
    onRefreshFleet: () -> Unit = {},
    onToggleAutoReconnect: (Boolean) -> Unit = {},
) {
    val haptics = LocalHapticFeedback.current
    val inspection = LocalInspectionMode.current
    val imeVisible = WindowInsets.isImeVisible

    val syncSpinAngle = if (state.syncBusy && !inspection) {
        val transition = rememberInfiniteTransition(label = "sync_spin")
        val deg by transition.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1000, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "sync_deg",
        )
        deg
    } else {
        0f
    }

    Scaffold(
        modifier = Modifier.fillMaxSize(),
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column {
                TopAppBar(
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.94f),
                        titleContentColor = MaterialTheme.colorScheme.onSurface,
                        actionIconContentColor = MaterialTheme.colorScheme.onSurface,
                    ),
                    title = {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            AncillaHaloMark(
                                size = 28.dp,
                                avatarHue = state.profile.character.avatar.hue,
                                animated = state.wsCallActive || state.offlineCallActive || state.syncBusy || state.orchestratorRuns.any { it.isLive },
                            )
                            Text(
                                text = state.profile.name,
                                style = MaterialTheme.typography.titleLarge,
                            )
                        }
                    },
                    actions = {
                        ConnectionStatusBadge(mode = state.connection.mode)
                        IconButton(
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                onReconnectSync()
                            },
                            enabled = !state.syncBusy,
                            modifier = Modifier
                                .minimumInteractiveComponentSize()
                                .size(44.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Default.Refresh,
                                contentDescription = "Sync and reconnect",
                                modifier = Modifier.graphicsLayer { rotationZ = syncSpinAngle },
                            )
                        }
                    },
                )
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            }
        },
        bottomBar = {
            if (!imeVisible) {
                Column {
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    NavigationBar(
                        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
                        tonalElevation = 0.dp,
                    ) {
                        val itemColors = NavigationBarItemDefaults.colors(
                            selectedIconColor = MaterialTheme.colorScheme.primary,
                            selectedTextColor = MaterialTheme.colorScheme.primary,
                            indicatorColor = MaterialTheme.colorScheme.primaryContainer,
                            unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
                            unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        NavigationBarItem(
                            selected = state.activeTab == CompanionTab.CALL,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onSelectTab(CompanionTab.CALL)
                            },
                            icon = { Icon(Icons.Default.Call, contentDescription = "Call") },
                            label = { Text("Voice") },
                            colors = itemColors,
                        )
                        NavigationBarItem(
                            selected = state.activeTab == CompanionTab.THREADS,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onSelectTab(CompanionTab.THREADS)
                            },
                            icon = { Icon(Icons.AutoMirrored.Filled.Chat, contentDescription = "Threads") },
                            label = { Text("Threads") },
                            colors = itemColors,
                        )
                        val hasLiveRun = state.orchestratorRuns.any { it.isLive }
                        NavigationBarItem(
                            selected = state.activeTab == CompanionTab.RUNS,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onSelectTab(CompanionTab.RUNS)
                            },
                            icon = {
                                Box {
                                    Icon(Icons.Default.Hub, contentDescription = "Runs")
                                    if (hasLiveRun) {
                                        Box(
                                            modifier = Modifier
                                                .align(Alignment.TopEnd)
                                                .size(8.dp)
                                                .clip(CircleShape)
                                                .background(AncillaPalette.BioEmerald),
                                        )
                                    }
                                }
                            },
                            label = { Text("Runs") },
                            colors = itemColors,
                        )
                        NavigationBarItem(
                            selected = state.activeTab == CompanionTab.SETTINGS,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onSelectTab(CompanionTab.SETTINGS)
                            },
                            icon = { Icon(Icons.Default.Settings, contentDescription = "Settings") },
                            label = { Text("Settings") },
                            colors = itemColors,
                        )
                    }
                }
            }
        },
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
            contentAlignment = Alignment.TopCenter,
        ) {
            Box(
                modifier = Modifier
                    .widthIn(max = 720.dp)
                    .fillMaxSize(),
            ) {
                AnimatedContent(
                    targetState = state.activeTab,
                    transitionSpec = {
                        fadeIn(AncillaMotion.EffectsFast) togetherWith fadeOut(AncillaMotion.EffectsFast)
                    },
                    label = "root_tab_content",
                ) { tab ->
                    when (tab) {
                        CompanionTab.CALL -> VoiceCallScreen(
                            state = state,
                            onToggleCall = onToggleCall,
                            onPttChange = onPttChange,
                            onToggleMute = onToggleMute,
                            onInterrupt = onInterrupt,
                            onHandoffMode = onHandoffMode,
                            onSendText = onSendText,
                            onDecideApproval = onDecideApproval,
                            onOpenModelManager = { onSelectTab(CompanionTab.SETTINGS) },
                            speechLevelProvider = speechLevelProvider,
                            onClearError = onClearError,
                            onClearStatus = onClearStatus,
                        )

                        CompanionTab.THREADS -> ThreadsScreen(
                            state = state,
                            onSelectConversation = onSelectConversation,
                            onNewConversation = onNewConversation,
                            onSelectSession = onSelectSession,
                            onOpenRunMonitor = { onSelectTab(CompanionTab.RUNS) },
                        )

                        CompanionTab.RUNS -> RunsScreen(
                            state = state,
                            onRefreshRuns = onRefreshRuns,
                        )

                        CompanionTab.SETTINGS -> SettingsScreen(
                            state = state,
                            onReconnectSync = onReconnectSync,
                            onPreviewContext = onPreviewContext,
                            onClearPreview = onClearPreview,
                            onDownloadRecommendedModels = onDownloadRecommendedModels,
                            onDownloadModel = onDownloadModel,
                            onCancelDownload = onCancelDownload,
                            onDeleteModel = onDeleteModel,
                            onSelectLlm = onSelectLlm,
                            onSelectAsr = onSelectAsr,
                            onUnpair = onUnpair,
                            onRefreshProviders = onRefreshProviders,
                            onRefreshFleet = onRefreshFleet,
                            onToggleAutoReconnect = onToggleAutoReconnect,
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun ConnectionStatusBadge(mode: ConnectionMode) {
    val extended = LocalAncillaExtendedColors.current
    val inspection = LocalInspectionMode.current

    val (label, dotColor, bgColor, borderColor) = when (mode) {
        ConnectionMode.LAN -> BadgeStyle(
            label = "LAN",
            dotColor = MaterialTheme.colorScheme.tertiary,
            bgColor = MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.7f),
            borderColor = MaterialTheme.colorScheme.tertiary.copy(alpha = 0.45f),
        )
        ConnectionMode.REMOTE -> BadgeStyle(
            label = "Remote",
            dotColor = MaterialTheme.colorScheme.primary,
            bgColor = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.7f),
            borderColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.45f),
        )
        ConnectionMode.CONNECTING -> BadgeStyle(
            label = "Connecting",
            dotColor = extended.amberWarning,
            bgColor = extended.amberContainer.copy(alpha = 0.85f),
            borderColor = extended.amberWarning.copy(alpha = 0.45f),
        )
        ConnectionMode.OFFLINE -> BadgeStyle(
            label = "Offline",
            dotColor = MaterialTheme.colorScheme.onSurfaceVariant,
            bgColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            borderColor = MaterialTheme.colorScheme.outlineVariant,
        )
    }

    val dotAlpha = if (mode == ConnectionMode.CONNECTING && !inspection) {
        val transition = rememberInfiniteTransition(label = "badge_pulse")
        val a by transition.animateFloat(
            initialValue = 0.35f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 700),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "badge_alpha",
        )
        a
    } else {
        1f
    }

    Surface(
        shape = MaterialTheme.shapes.small,
        color = bgColor,
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier.padding(end = 4.dp),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(dotColor.copy(alpha = dotAlpha)),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

private data class BadgeStyle(
    val label: String,
    val dotColor: Color,
    val bgColor: Color,
    val borderColor: Color,
)

@Preview(
    showBackground = true,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    showSystemUi = true,
    device = "spec:width=412dp,height=915dp,dpi=420",
)
@Composable
private fun AncillaScaffoldPreview() {
    AncillaTheme {
        AncillaCompanionScaffold(
            state = PreviewFixtures.listeningWithTranscriptState,
            speechLevelProvider = { 0.62f },
            onReconnectSync = {},
            onSelectTab = {},
            onToggleCall = {},
            onPttChange = {},
            onToggleMute = {},
            onInterrupt = {},
            onHandoffMode = {},
            onSendText = {},
            onDecideApproval = { _, _ -> },
            onClearError = {},
            onClearStatus = {},
            onSelectConversation = {},
            onNewConversation = {},
            onSelectSession = {},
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
