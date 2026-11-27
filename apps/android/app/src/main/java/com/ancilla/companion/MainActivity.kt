package com.ancilla.companion

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionContainer
import com.ancilla.companion.ui.CompanionTab
import com.ancilla.companion.ui.call.VoiceCallScreen
import com.ancilla.companion.ui.pairing.PairingScreen
import com.ancilla.companion.ui.settings.SettingsScreen
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.threads.ThreadsScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val app = application as AncillaApp
        setContent {
            val readyContainer by produceState<CompanionContainer?>(initialValue = app.peekContainerOrNull()) {
                if (value == null) {
                    value = withContext(Dispatchers.IO) { app.container }
                }
            }
            AncillaTheme {
                val container = readyContainer
                if (container == null) {
                    Box(modifier = Modifier.fillMaxSize())
                } else {
                    AncillaCompanionRoot(container = container)
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AncillaCompanionRoot(container: CompanionContainer) {
    val state by container.uiState.collectAsState()

    if (!state.isHydrated) {
        Box(modifier = Modifier.fillMaxSize())
        return
    }

    if (!state.isPaired) {
        PairingScreen(
            busy = state.pairingBusy,
            errorMessage = state.errorMessage,
            onPairQrJson = { json, name -> container.pairWithQrJson(json, name) },
            onPairManual = { url, code, pin, name -> container.pairManually(url, code, pin, name) },
        )
        return
    }

    Scaffold(
        modifier = Modifier.fillMaxSize(),
        topBar = {
            TopAppBar(
                title = { Text(state.profile.name) },
                actions = {
                    ConnectionStatusBadge(mode = state.connection.mode)
                    IconButton(
                        onClick = { container.reconnectAndSync() },
                        enabled = !state.syncBusy,
                    ) {
                        Icon(Icons.Default.Refresh, contentDescription = "Sync and reconnect")
                    }
                },
            )
        },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = state.activeTab == CompanionTab.CALL,
                    onClick = { container.selectTab(CompanionTab.CALL) },
                    icon = { Icon(Icons.Default.Call, contentDescription = "Call") },
                    label = { Text("Voice") },
                )
                NavigationBarItem(
                    selected = state.activeTab == CompanionTab.THREADS,
                    onClick = { container.selectTab(CompanionTab.THREADS) },
                    icon = { Icon(Icons.AutoMirrored.Filled.Chat, contentDescription = "Threads") },
                    label = { Text("Threads") },
                )
                NavigationBarItem(
                    selected = state.activeTab == CompanionTab.SETTINGS,
                    onClick = { container.selectTab(CompanionTab.SETTINGS) },
                    icon = { Icon(Icons.Default.Settings, contentDescription = "Settings") },
                    label = { Text("Settings") },
                )
            }
        },
    ) { padding ->
        Box(modifier = Modifier.padding(padding).fillMaxSize()) {
            when (state.activeTab) {
                CompanionTab.CALL -> VoiceCallScreen(
                    state = state,
                    onToggleCall = { container.toggleVoiceCall() },
                    onPttChange = { down -> container.setPushToTalk(down) },
                    onToggleMute = { container.toggleMute() },
                    onInterrupt = { container.interruptPlayback() },
                    onHandoffMode = { mode -> container.setHandoffMode(mode) },
                    onSendText = { txt -> container.sendUserTextTurn(txt) },
                    onDecideApproval = { item, allow -> container.decideApproval(item, allow) },
                    onOpenModelManager = { container.selectTab(CompanionTab.SETTINGS) },
                )

                CompanionTab.THREADS -> ThreadsScreen(
                    state = state,
                    onSelectConversation = { id -> container.selectConversation(id) },
                    onNewConversation = { container.createNewConversation() },
                    onSelectSession = { sid -> container.selectSession(sid) },
                )

                CompanionTab.SETTINGS -> SettingsScreen(
                    state = state,
                    onReconnectSync = { container.reconnectAndSync() },
                    onPreviewContext = { q -> container.previewLocalContext(q) },
                    onClearPreview = { container.clearContextPreview() },
                    onDownloadRecommendedModels = { container.downloadRecommendedModels() },
                    onDownloadModel = { spec -> container.downloadModel(spec) },
                    onCancelDownload = { id -> container.cancelModelDownload(id) },
                    onDeleteModel = { spec -> container.deleteModel(spec) },
                    onSelectLlm = { id -> container.selectActiveLlm(id) },
                    onSelectAsr = { id -> container.selectActiveAsr(id) },
                    onUnpair = { container.unpair() },
                )
            }
        }
    }
}

@Composable
fun ConnectionStatusBadge(mode: ConnectionMode) {
    val (label, dotColor) = when (mode) {
        ConnectionMode.LAN -> "LAN" to Color(0xFF34D399)
        ConnectionMode.REMOTE -> "Remote" to Color(0xFF38BDF8)
        ConnectionMode.CONNECTING -> "Connecting" to Color(0xFFFBBF24)
        ConnectionMode.OFFLINE -> "Offline" to Color(0xFF94A3B8)
    }
    Surface(
        shape = MaterialTheme.shapes.small,
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.padding(end = 6.dp),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .background(dotColor, CircleShape),
            )
            Text(text = label, style = MaterialTheme.typography.labelMedium)
        }
    }
}
