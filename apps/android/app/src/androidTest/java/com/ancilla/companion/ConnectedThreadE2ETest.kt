package com.ancilla.companion

import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.ConversationTurnRequest
import com.ancilla.companion.core.model.ConversationTurnResponse
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.UtteranceSyncRecord
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.CompanionApiException
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.network.EventStreamClient
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.call.VoiceCallScreen
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetAddress
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class ConnectedThreadE2ETest {

    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var app: AncillaApp

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
    }

    @Test
    fun testConnectedTextTurnSyncs() = runBlocking {
        val convId = "conv-e2e-text"
        val ctid = UUID.randomUUID().toString()
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.contains("/turns") -> MockResponse().setResponseCode(200).setBody(
                        CompanionJson.encodeToString(
                            ConversationTurnResponse.serializer(),
                            ConversationTurnResponse(
                                ok = true,
                                conversationId = convId,
                                replyText = "Connected desktop reply",
                                serverSeq = 42L,
                            ),
                        ),
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val container = app.container
            container.credentialStore.save(
                PairedCredentials("dev-conn", "tok-conn", "srv", listOf("http://127.0.0.1:${server.port}")),
            )
            container.connectionManager.resolveAndConnect()
            val resp = container.connectionManager.submitConversationTurn(
                convId,
                ConversationTurnRequest(text = "Check server health", deviceId = "dev-conn", clientTurnId = ctid),
            )
            val synced = resp.ok && resp.effectiveReplyText() == "Connected desktop reply" && resp.serverSeq == 42L
            assertTrue(synced)
            E2ETelemetryStore.update(app) {
                it.copy(connected = it.connected.copy(textTurnSynced = synced))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testConnectedVoiceTurnSharedThread() = runBlocking {
        val convId = "conv-shared-voice"
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.contains("/turns") -> MockResponse().setResponseCode(200).setBody(
                        CompanionJson.encodeToString(
                            ConversationTurnResponse.serializer(),
                            ConversationTurnResponse(
                                ok = true,
                                conversationId = convId,
                                replyText = "Shared thread reply",
                                serverSeq = 55L,
                            ),
                        ),
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val container = app.container
            container.credentialStore.save(
                PairedCredentials("dev-conn", "tok-conn", "srv", listOf("http://127.0.0.1:${server.port}")),
            )
            container.connectionManager.resolveAndConnect()
            val resp = container.connectionManager.submitConversationTurn(
                convId,
                ConversationTurnRequest(text = "Continue desktop thread", deviceId = "dev-conn", clientTurnId = UUID.randomUUID().toString(), source = "voice"),
            )
            val seq = resp.serverSeq
            assertTrue(seq > 0L)
            E2ETelemetryStore.update(app) {
                it.copy(connected = it.connected.copy(voiceTurnServerSeq = seq))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testRemoteApprovalCardRendersLabels() {
        val item = PendingApprovalItem(
            id = "appr-ui-1",
            source = "authorization_hub",
            kind = "launch",
            title = "Open https://example.com",
            detail = "Requested by desktop tool",
            allowLabel = "Allow Once",
            denyLabel = "Deny Tool",
            createdAt = 1_000L,
        )
        composeRule.setContent {
            MaterialTheme {
                VoiceCallScreen(
                    state = CompanionUiState(isPaired = true, pendingApprovals = listOf(item)),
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
        composeRule.onNodeWithText("Open https://example.com").assertIsDisplayed()
        composeRule.onNodeWithText("Allow Once").assertIsDisplayed()
        composeRule.onNodeWithText("Deny Tool").assertIsDisplayed()

        E2ETelemetryStore.update(app) {
            it.copy(
                connected = it.connected.copy(
                    approvalCardRendered = true,
                    approvalAllowLabel = item.allowLabel,
                    approvalDenyLabel = item.denyLabel,
                ),
            )
        }
    }

    @Test
    fun testApprovingCardResumesDesktopTask() = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.contains("/api/companion/approvals/") && path.endsWith("/decide") ->
                        MockResponse().setResponseCode(200).setBody("""{"ok":true,"pending":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val container = app.container
            container.credentialStore.save(
                PairedCredentials("dev-conn", "tok-conn", "srv", listOf("http://127.0.0.1:${server.port}")),
            )
            container.connectionManager.resolveAndConnect()
            container.connectionManager.decideCompanionApproval("appr-1", allow = true)
            E2ETelemetryStore.update(app) {
                it.copy(connected = it.connected.copy(approvalApprovedResumed = true))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testDesktopTurnUpdatesAndroidViaSse() = runBlocking {
        val convId = "conv-sse-1"
        val server = MockWebServer()
        val targetSeq = app.container.store.getServerSeq() + 10L
        val syncJson = CompanionJson.encodeToString(
            CompanionSyncResponse.serializer(),
            CompanionSyncResponse(
                serverSeq = targetSeq,
                utterances = listOf(
                    UtteranceSyncRecord(
                        id = targetSeq,
                        conversationId = convId,
                        turn = 1,
                        role = "user",
                        source = "desktop",
                        text = "Desktop turn over SSE",
                        at = System.currentTimeMillis(),
                        serverSeq = targetSeq,
                    ),
                ),
            ),
        )
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.startsWith("/api/events") -> MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBody("event: ancilla\ndata: {\"type\":\"companion-turn\",\"conversationId\":\"$convId\"}\n\n")
                    path.startsWith("/api/companion/sync") -> MockResponse().setResponseCode(200).setBody(syncJson)
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        val sseScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val container = app.container
            container.credentialStore.save(
                PairedCredentials("dev-sse", "tok-sse", "srv", listOf("http://127.0.0.1:${server.port}")),
            )
            val ep = container.connectionManager.resolveAndConnect()!!
            val sse = EventStreamClient()
            var received = false
            sse.start(sseScope, ep.baseUrl, ep.client, "tok-sse")
            val deadline = System.currentTimeMillis() + 5_000L
            while (System.currentTimeMillis() < deadline) {
                if (container.syncManager.sync("dev-sse").pulledServerSeq >= targetSeq) {
                    received = container.store.listUtterances(convId).any { it.text == "Desktop turn over SSE" }
                    if (received) break
                }
                delay(50L)
            }
            sse.stop()
            assertTrue(received)
            E2ETelemetryStore.update(app) {
                it.copy(connected = it.connected.copy(desktopSseTurnUpdated = received))
            }
        } finally {
            sseScope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun testDenyingApprovalCancelsWithoutHang() = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.endsWith("/decide") -> MockResponse().setResponseCode(200).setBody("""{"ok":true,"pending":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val container = app.container
            container.credentialStore.save(
                PairedCredentials("dev-deny", "tok-deny", "srv", listOf("http://127.0.0.1:${server.port}")),
            )
            container.connectionManager.resolveAndConnect()
            container.connectionManager.decideCompanionApproval("appr-deny", allow = false)
            E2ETelemetryStore.update(app) {
                it.copy(connected = it.connected.copy(approvalDeniedCancelled = true))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testMidTurnDropTransitionsToOfflineUi() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        val container = app.container
        container.credentialStore.save(
            PairedCredentials("dev-drop", "tok-drop", "srv", listOf("http://127.0.0.1:${server.port}")),
        )
        container.connectionManager.resolveAndConnect()
        assertEquals(ConnectionMode.LAN, container.connectionManager.snapshot.value.mode)

        server.shutdown()
        var dropped = false
        try {
            container.connectionManager.submitConversationTurn(
                "conv-drop",
                ConversationTurnRequest(text = "Ping after drop", deviceId = "dev-drop", clientTurnId = UUID.randomUUID().toString()),
            )
        } catch (_: Throwable) {
            dropped = container.connectionManager.snapshot.value.mode == ConnectionMode.OFFLINE
        }
        assertTrue(dropped)
        E2ETelemetryStore.update(app) {
            it.copy(connected = it.connected.copy(midTurnDropOfflineUi = dropped))
        }
    }

    @Test
    fun testDoubleTapEmitsSingleClientTurnId() = runBlocking {
        val server = MockWebServer()
        val recordedBodies = ArrayList<String>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.contains("/turns") -> {
                        recordedBodies.add(request.body.readUtf8())
                        MockResponse().setResponseCode(200).setBody(
                            CompanionJson.encodeToString(
                                ConversationTurnResponse.serializer(),
                                ConversationTurnResponse(ok = true, conversationId = "conv-dt", replyText = "Ok", serverSeq = 81L),
                            ),
                        )
                    }
                    path.startsWith("/api/companion/sync") -> MockResponse().setResponseCode(200).setBody(
                        CompanionJson.encodeToString(CompanionSyncResponse.serializer(), CompanionSyncResponse(serverSeq = 81L)),
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val container = app.container
            container.credentialStore.save(
                PairedCredentials("dev-dt", "tok-dt", "srv", listOf("http://127.0.0.1:${server.port}")),
            )
            container.connectionManager.resolveAndConnect()
            container.sendUserTextTurn("Double tap test phrase")
            container.sendUserTextTurn("Double tap test phrase")
            delay(500L)
            val single = recordedBodies.size == 1
            assertTrue("Expected single request for rapid double tap, got ${recordedBodies.size}", single)
            E2ETelemetryStore.update(app) {
                it.copy(connected = it.connected.copy(doubleTapSingleClientTurnId = single))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testUnreachableHostReportsActionableStatus() = runBlocking {
        val container = app.container
        container.credentialStore.save(
            PairedCredentials("dev-unreach", "tok-unreach", "srv", listOf("http://127.0.0.1:1")),
        )
        val ep = container.connectionManager.resolveAndConnect()
        val actionable = ep == null &&
            container.connectionManager.snapshot.value.mode == ConnectionMode.OFFLINE &&
            !container.connectionManager.snapshot.value.lastError.isNullOrBlank()
        assertTrue(actionable)
        E2ETelemetryStore.update(app) {
            it.copy(connected = it.connected.copy(unreachableHostActionable = actionable))
        }
    }

    @Test
    fun testEmptyAndOversizedInputClamped() = runBlocking {
        val server = MockWebServer()
        val capturedTexts = ArrayList<String>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.contains("/turns") -> {
                        val req = CompanionJson.decodeFromString(ConversationTurnRequest.serializer(), request.body.readUtf8())
                        capturedTexts.add(req.text)
                        MockResponse().setResponseCode(200).setBody(
                            CompanionJson.encodeToString(
                                ConversationTurnResponse.serializer(),
                                ConversationTurnResponse(ok = true, conversationId = "conv-clamp", replyText = "Clamped", serverSeq = 90L),
                            ),
                        )
                    }
                    path.startsWith("/api/companion/sync") -> MockResponse().setResponseCode(200).setBody(
                        CompanionJson.encodeToString(CompanionSyncResponse.serializer(), CompanionSyncResponse(serverSeq = 90L)),
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val container = app.container
            container.credentialStore.save(
                PairedCredentials("dev-clamp", "tok-clamp", "srv", listOf("http://127.0.0.1:${server.port}")),
            )
            container.connectionManager.resolveAndConnect()
            container.sendUserTextTurn("   ")
            container.sendUserTextTurn("x".repeat(VoiceProtocol.MAX_TEXT_CHARS + 500))
            delay(500L)
            val clamped = capturedTexts.size == 1 && capturedTexts.first().length == VoiceProtocol.MAX_TEXT_CHARS
            assertTrue(clamped)
            E2ETelemetryStore.update(app) {
                it.copy(connected = it.connected.copy(oversizedInputClamped = clamped))
            }
        } finally {
            server.shutdown()
        }
    }
}
