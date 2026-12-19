package com.ancilla.companion

import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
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
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewFontScale
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.voice.AudioSpectrumAnalyzer
import com.ancilla.companion.ui.CompanionContainer
import com.ancilla.companion.ui.CompanionTab
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.call.VoiceCallScreen
import com.ancilla.companion.ui.components.AncillaHaloMark
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.components.ancillaGlassPanel
import com.ancilla.companion.ui.components.rememberAncillaReducedMotion
import com.ancilla.companion.ui.pairing.PairingScreen
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.runs.RunsScreen
import com.ancilla.companion.ui.settings.SettingsScreen
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaColors
import com.ancilla.companion.ui.threads.ThreadsScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(
                android.graphics.Color.TRANSPARENT,
                android.graphics.Color.TRANSPARENT,
            ),
            navigationBarStyle = SystemBarStyle.auto(
                android.graphics.Color.TRANSPARENT,
                android.graphics.Color.TRANSPARENT,
            ),
        )

        val app = application as AncillaApp
        setContent {
            val darkTheme = isSystemInDarkTheme()
            val view = LocalView.current
            if (!view.isInEditMode) {
                SideEffect {
                    val controller = WindowCompat.getInsetsController(window, view)
                    controller.isAppearanceLightStatusBars = !darkTheme
                    controller.isAppearanceLightNavigationBars = !darkTheme
                }
            }

            val readyContainer by produceState<CompanionContainer?>(initialValue = app.peekContainerOrNull()) {
                if (value == null) {
                    value = withContext(Dispatchers.IO) { app.container }
                }
            }

            val container = readyContainer
            if (container == null) {
                AncillaTheme(darkTheme = darkTheme) {
                    AncillaLoadingSplash()
                }
            } else {
                AncillaCompanionRoot(container = container, darkTheme = darkTheme)
            }
        }
    }
}

@Composable
private fun AncillaLoadingSplash() {
    val colors = LocalAncillaColors.current
    Box(
        modifier = Modifier
            .fillMaxSize()
            .ancillaCanvasGlow(isDark = colors.isDark, colors = colors),
        contentAlignment = Alignment.Center,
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
                color = colors.fgMuted,
            )
        }
    }
}

@Composable
fun AncillaCompanionRoot(
    container: CompanionContainer,
    darkTheme: Boolean = isSystemInDarkTheme(),
) {
    val state by container.uiState.collectAsState()
    val speechLevel by container.speechLevel.collectAsState()
    val speechBands by container.speechBands.collectAsState()

    AncillaTheme(
        darkTheme = darkTheme,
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
            speechBandsProvider = { speechBands },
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
            onLoadModel = { modelId -> container.loadLocalModel(modelId) },
            onUnloadModel = { modelId -> container.unloadLocalModel(modelId) },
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
    onLoadModel: ((String) -> Unit)? = null,
    onUnloadModel: ((String?) -> Unit)? = null,
    speechBandsProvider: () -> FloatArray = { FloatArray(AudioSpectrumAnalyzer.BAND_COUNT) },
) {
    val haptics = LocalHapticFeedback.current
    val inspection = LocalInspectionMode.current
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()
    val imeVisible = WindowInsets.isImeVisible

    val syncSpinAngle = if (state.syncBusy && !inspection && !reducedMotion) {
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

    Box(
        modifier = Modifier
            .fillMaxSize()
            .ancillaCanvasGlow(isDark = colors.isDark, colors = colors),
    ) {
        Scaffold(
            modifier = Modifier.fillMaxSize(),
            containerColor = Color.Transparent,
            topBar = {
                Column(
                    modifier = Modifier.ancillaGlassPanel(
                        cornerRadius = 0.dp,
                        containerColor = colors.glassBg,
                        borderColor = colors.border,
                        colors = colors,
                    ),
                ) {
                    TopAppBar(
                        colors = TopAppBarDefaults.topAppBarColors(
                            containerColor = Color.Transparent,
                            titleContentColor = colors.fg,
                            actionIconContentColor = colors.fg,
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
                                    color = colors.fg,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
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
                                modifier = Modifier.size(48.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Refresh,
                                    contentDescription = "Sync and reconnect",
                                    tint = if (state.syncBusy) colors.cyberText else colors.fg,
                                    modifier = Modifier.graphicsLayer { rotationZ = syncSpinAngle },
                                )
                            }
                        },
                    )
                    HorizontalDivider(color = colors.border)
                }
            },
            bottomBar = {
                if (!imeVisible) {
                    Column {
                        HorizontalDivider(color = colors.border)
                        NavigationBar(
                            containerColor = colors.bgSidebar,
                            tonalElevation = 0.dp,
                        ) {
                            val itemColors = NavigationBarItemDefaults.colors(
                                selectedIconColor = colors.brandText,
                                selectedTextColor = colors.brandText,
                                indicatorColor = colors.brandSoft.compositeOver(colors.bgSidebar),
                                unselectedIconColor = colors.fgMuted,
                                unselectedTextColor = colors.fgMuted,
                            )
                            NavigationBarItem(
                                selected = state.activeTab == CompanionTab.CALL,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                    onSelectTab(CompanionTab.CALL)
                                },
                                icon = { Icon(Icons.Default.Call, contentDescription = "Call") },
                                label = {
                                    Text(
                                        text = "Voice",
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                },
                                colors = itemColors,
                            )
                            NavigationBarItem(
                                selected = state.activeTab == CompanionTab.THREADS,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                    onSelectTab(CompanionTab.THREADS)
                                },
                                icon = { Icon(Icons.AutoMirrored.Filled.Chat, contentDescription = "Threads") },
                                label = {
                                    Text(
                                        text = "Threads",
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                },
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
                                                    .size(7.dp)
                                                    .clip(CircleShape)
                                                    .background(colors.brand),
                                            )
                                        }
                                    }
                                },
                                label = {
                                    Text(
                                        text = "Runs",
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                },
                                colors = itemColors,
                            )
                            NavigationBarItem(
                                selected = state.activeTab == CompanionTab.SETTINGS,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                    onSelectTab(CompanionTab.SETTINGS)
                                },
                                icon = { Icon(Icons.Default.Settings, contentDescription = "Settings") },
                                label = {
                                    Text(
                                        text = "Settings",
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                },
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
                            if (reducedMotion) {
                                EnterTransition.None togetherWith ExitTransition.None
                            } else {
                                fadeIn(AncillaMotion.EffectsFast) togetherWith fadeOut(AncillaMotion.EffectsFast)
                            }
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
                                speechBandsProvider = speechBandsProvider,
                                onClearError = onClearError,
                                onClearStatus = onClearStatus,
                            )

                            CompanionTab.THREADS -> ThreadsScreen(
                                state = state,
                                onSelectConversation = onSelectConversation,
                                onNewConversation = onNewConversation,
                                onSelectSession = onSelectSession,
                                onOpenRunMonitor = { onSelectTab(CompanionTab.RUNS) },
                                onLoadModel = onLoadModel,
                                onUnloadModel = onUnloadModel,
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
                                onLoadModel = onLoadModel,
                                onUnloadModel = onUnloadModel,
                            )
                        }
                    }
                }
            }
        }
    }
}

internal data class ConnectionBadgePalette(
    val label: String,
    val dotColor: Color,
    val bgColor: Color,
    val borderColor: Color,
    val textColor: Color,
)

internal fun resolveConnectionBadgePalette(
    mode: ConnectionMode,
    colors: AncillaExtendedColors,
): ConnectionBadgePalette = when (mode) {
    ConnectionMode.LAN -> ConnectionBadgePalette(
        label = "LAN",
        dotColor = colors.ok,
        bgColor = colors.okSoft.compositeOver(colors.bg),
        borderColor = colors.ok.copy(alpha = 0.38f),
        textColor = colors.okText,
    )
    ConnectionMode.REMOTE -> ConnectionBadgePalette(
        label = "Remote",
        dotColor = colors.cyber,
        bgColor = colors.cyberSoft.compositeOver(colors.bg),
        borderColor = colors.cyberLine,
        textColor = colors.cyberText,
    )
    ConnectionMode.CONNECTING -> ConnectionBadgePalette(
        label = "Connecting",
        dotColor = colors.warn,
        bgColor = colors.warnSoft.compositeOver(colors.bg),
        borderColor = colors.warnLine,
        textColor = colors.warnText,
    )
    ConnectionMode.OFFLINE -> ConnectionBadgePalette(
        label = "Offline",
        dotColor = colors.fgSubtle,
        bgColor = colors.bgSunken,
        borderColor = colors.borderStrong,
        textColor = colors.fgMuted,
    )
}

@Composable
fun ConnectionStatusBadge(mode: ConnectionMode) {
    val colors = LocalAncillaColors.current
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    val style = resolveConnectionBadgePalette(mode = mode, colors = colors)

    val dotAlpha = if (mode == ConnectionMode.CONNECTING && !inspection && !reducedMotion) {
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
        shape = RoundedCornerShape(AncillaRadii.chip),
        color = style.bgColor,
        border = BorderStroke(1.dp, style.borderColor),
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
                    .background(style.dotColor.copy(alpha = dotAlpha)),
            )
            Text(
                text = style.label,
                style = MaterialTheme.typography.labelMedium,
                color = style.textColor,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    showSystemUi = true,
    device = "spec:width=412dp,height=915dp,dpi=420",
)
@Composable
private fun AncillaScaffoldPreview() {
    AncillaTheme(darkTheme = true) {
        AncillaCompanionScaffold(
            state = PreviewFixtures.listeningWithTranscriptState.copy(
                orchestratorRuns = PreviewFixtures.sampleOrchestratorRuns,
            ),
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun AncillaScaffoldCompactDarkPreview() {
    AncillaTheme(darkTheme = true) {
        AncillaCompanionScaffold(
            state = PreviewFixtures.pairedVoiceEmptyState,
            speechLevelProvider = { 0f },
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun AncillaScaffoldLightPreview() {
    val remoteLightState = PreviewFixtures.listeningWithTranscriptState.copy(
        connection = PreviewFixtures.pairedVoiceEmptyState.connection.copy(mode = ConnectionMode.REMOTE),
        orchestratorRuns = PreviewFixtures.sampleOrchestratorRuns,
    )
    AncillaTheme(darkTheme = false) {
        AncillaCompanionScaffold(
            state = remoteLightState,
            speechLevelProvider = { 0.45f },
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@PreviewFontScale
@Composable
private fun AncillaScaffoldFontScalePreview() {
    AncillaTheme(darkTheme = true) {
        AncillaCompanionScaffold(
            state = PreviewFixtures.pairedVoiceEmptyState.copy(
                orchestratorRuns = PreviewFixtures.sampleOrchestratorRuns,
            ),
            speechLevelProvider = { 0.35f },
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

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun AncillaLoadingSplashDarkPreview() {
    AncillaTheme(darkTheme = true) {
        AncillaLoadingSplash()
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
private fun AncillaLoadingSplashLightPreview() {
    AncillaTheme(darkTheme = false) {
        AncillaLoadingSplash()
    }
}
