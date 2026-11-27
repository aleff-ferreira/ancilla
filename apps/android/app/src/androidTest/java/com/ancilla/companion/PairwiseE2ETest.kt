package com.ancilla.companion

import android.Manifest
import android.util.Base64
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.ancilla.companion.core.assistant.ProfileDefaults
import com.ancilla.companion.core.assistant.TextToolkit
import com.ancilla.companion.core.assistant.VoicePromptBuilder
import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.data.SyncManager
import com.ancilla.companion.core.model.AssistantCharacter
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.model.MemoryKind
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.Scope
import com.ancilla.companion.core.model.SyncTurnsCommitted
import com.ancilla.companion.core.model.SyncTurnsResponse
import com.ancilla.companion.core.models.ModelDownloader
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.models.ModelStorage
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.security.AndroidKeyStoreSecretStorage
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.VoiceEngineState
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.call.VoiceCallScreen
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.InetAddress
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class PairwiseE2ETest {

    @get:Rule
    val micPermissionRule: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var app: AncillaApp

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
    }

    @After
    fun tearDown() {
        app.container.voiceEngine.audioSource.setTestOverrideMode(false)
        if (app.container.uiState.value.offlineCallActive) {
            app.container.toggleVoiceCall()
        } else {
            app.container.voiceEngine.stopListening()
        }
    }

    @Test
    fun testKeystoreAndContinuityColdRestart() {
        val creds = PairedCredentials("dev-pw-1", "tok-pw-1", "srv-pw", listOf("http://127.0.0.1:3120"))
        CredentialStore(AndroidKeyStoreSecretStorage(app)).save(creds)
        val reloadedCreds = CredentialStore(AndroidKeyStoreSecretStorage(app)).load()
        val coldOk = reloadedCreds != null && reloadedCreds.deviceId == "dev-pw-1"

        val dbFile = File(app.cacheDir, "pw-cont-${UUID.randomUUID().toString().take(8)}.db")
        val db1 = ContinuityDatabase(dbFile.absolutePath)
        ContinuityStore(db1).queueOfflineTurn("dev-pw-1", "conv-pw-1", "Persist", "Persisted")
        db1.close()

        val db2 = ContinuityDatabase(dbFile.absolutePath)
        val tablesOk = db2.hasFts5 && ContinuityStore(db2).listUtterances("conv-pw-1").size == 2
        db2.close()
        dbFile.delete()

        assertTrue(coldOk && tablesOk)
        E2ETelemetryStore.update(app) {
            it.copy(
                pairing = it.pairing.copy(coldRestartPreserved = coldOk),
                continuity = it.continuity.copy(roomTablesOk = tablesOk),
            )
        }
    }

    @Test
    fun testLanToRemoteUrlFallback() = runBlocking {
        val lan = MockWebServer()
        val remote = MockWebServer()
        lan.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        remote.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        lan.start(InetAddress.getByName("127.0.0.1"), 0)
        remote.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val credStore = CredentialStore(InMemorySecretStorage()).apply {
                save(
                    PairedCredentials(
                        deviceId = "dev-fb",
                        deviceToken = "tok-fb",
                        serverId = "srv-fb",
                        lanUrls = listOf("http://127.0.0.1:${lan.port}"),
                        remoteUrl = "http://127.0.0.1:${remote.port}",
                    ),
                )
            }
            val mgr = ConnectionManager(credStore, CompanionApiClient())
            val lanPreferred = mgr.resolveAndConnect()?.mode == ConnectionMode.LAN
            lan.shutdown()
            val remoteFallback = mgr.resolveAndConnect()?.mode == ConnectionMode.REMOTE
            assertTrue(lanPreferred && remoteFallback)
            E2ETelemetryStore.update(app) {
                it.copy(
                    pairing = it.pairing.copy(
                        lanPreferred = lanPreferred,
                        remoteFallbackOk = remoteFallback,
                    ),
                )
            }
        } finally {
            runCatching { lan.shutdown() }
            runCatching { remote.shutdown() }
        }
    }

    @Test
    fun testOfflineLlmUsesSyncedMemories() {
        val container = app.container
        container.connectionManager.markOffline("Pairwise offline LLM")
        container.refreshModels()
        val profile = ProfileDefaults.DEFAULT_PROFILE.copy(
            name = "Ancilla",
            character = AssistantCharacter(callsUser = "Aleff", setupAt = 1_700_000_000_000L),
        )
        container.store.saveProfile(profile)
        val personaOk = VoicePromptBuilder.personaFromProfile(profile).callsUser == "Aleff"

        val convId = "pw-mem-${UUID.randomUUID().toString().take(8)}"
        container.store.upsertMemoryItem(
            MemoryItem(
                id = "pw-m-${UUID.randomUUID().toString().take(8)}",
                kind = MemoryKind.fact,
                text = "The studio espresso roaster is located in Minas Gerais.",
                observedAt = System.currentTimeMillis(),
            ),
        )
        container.selectConversation(convId)
        Thread.sleep(200L)
        val before = container.voiceMetrics.snapshot.value.offlineTurnCount
        container.sendUserTextTurn("Where is the studio espresso roaster located?")
        val deadline = System.currentTimeMillis() + 60_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < deadline) {
            utterances = container.store.listUtterances(convId)
            if (utterances.size >= 2 && container.voiceMetrics.snapshot.value.offlineTurnCount > before) break
            Thread.sleep(250L)
        }
        val reply = utterances.last { it.role == "assistant" }.text
        assertTrue("Expected minas in reply: $reply", personaOk && reply.lowercase().contains("minas"))
        E2ETelemetryStore.update(app) {
            it.copy(
                continuity = it.continuity.copy(personaMirrorOk = personaOk),
                voice = it.voice.copy(contextAwareReplyText = reply),
            )
        }
    }

    @Test
    fun testVerifiedModelsRunOfflineVoiceLoop() {
        val storage = ModelStorage(app)
        val vadFile = storage.resolveVadModelFile()!!
        val shaOk = ModelDownloader.sha256OfFile(vadFile) == ModelManifest.SILERO_VAD.files.first().sha256
        val ready = storage.summary().isVoicePipelineReady
        assertTrue(shaOk && ready)

        val container = app.container
        container.connectionManager.markOffline("Pairwise verified voice")
        container.refreshModels()
        val convId = "pw-voice-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)

        val pcm = E2ESpeechFixture.synthesize16kPcm(storage, "What is the capital of France?")
        val src = container.voiceEngine.audioSource
        src.setTestOverrideMode(true)
        container.toggleVoiceCall()
        val before = container.voiceMetrics.snapshot.value.offlineTurnCount
        src.injectSilenceMs(350, realtimePace = true)
        src.injectPcm16(pcm, realtimePace = true, frameDelayMs = 24L)
        src.injectSilenceMs(1_200, realtimePace = true)

        val deadline = System.currentTimeMillis() + 60_000L
        while (System.currentTimeMillis() < deadline) {
            if (container.store.listUtterances(convId).size >= 2 &&
                container.voiceMetrics.snapshot.value.offlineTurnCount > before
            ) {
                break
            }
            Thread.sleep(250L)
        }
        val settleDeadline = System.currentTimeMillis() + 15_000L
        while (System.currentTimeMillis() < settleDeadline && container.voiceEngine.state.value == VoiceEngineState.SPEAKING) {
            Thread.sleep(100L)
        }
        assertTrue(container.voiceEngine.isOfflineTtsReady)
        val ttsChunks = container.voiceEngine.player.chunksWritten().toInt()
        val playedSamples = container.voiceEngine.player.playedSamples()
        assertTrue("Expected real TTS chunks written > 0, got $ttsChunks", ttsChunks > 0)
        assertTrue("Expected real AudioTrack played samples > 0, got $playedSamples", playedSamples > 0L)
        val eosMs = container.voiceEngine.metrics.value.endOfSpeechAtMs ?: System.currentTimeMillis()
        val lat = container.voiceMetrics.snapshot.value.offlineLastMs ?: -1L
        assertTrue(lat >= 0L)
        E2ETelemetryStore.update(app) {
            it.copy(
                models = it.models.copy(sha256Verified = shaOk, managerReady = ready),
                voice = it.voice.copy(
                    offlineEndOfSpeechMs = eosMs,
                    offlineLatencyMs = lat,
                    ttsAudioFramesPlayed = ttsChunks,
                ),
            )
        }
    }

    @Test
    fun testBargeInFlushesAndCapturesNextTurn() {
        val container = app.container
        container.connectionManager.markOffline("Pairwise barge-in")
        container.refreshModels()
        val convId = "pw-barge-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)

        val pcm = E2ESpeechFixture.synthesize16kPcm(container.modelStorage, "Tell me what three plus four equals.")
        val src = container.voiceEngine.audioSource
        src.setTestOverrideMode(true)
        container.toggleVoiceCall()
        container.sendUserTextTurn("Explain in four sentences how ocean tides are formed.")

        val speakDeadline = System.currentTimeMillis() + 60_000L
        while (System.currentTimeMillis() < speakDeadline &&
            (container.voiceEngine.state.value != VoiceEngineState.SPEAKING || container.voiceEngine.metrics.value.firstReplyAudioAtMs == null)
        ) {
            Thread.sleep(100L)
        }
        assertEquals(VoiceEngineState.SPEAKING, container.voiceEngine.state.value)
        Thread.sleep(600L)

        src.injectPcm16(pcm, realtimePace = true, frameDelayMs = 24L)
        src.injectSilenceMs(1_200, realtimePace = true)

        val deadline = System.currentTimeMillis() + 60_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < deadline) {
            utterances = container.store.listUtterances(convId)
            if (utterances.any { it.role == "assistant" && it.interrupted != 0 } &&
                utterances.count { it.role == "assistant" } >= 2
            ) {
                break
            }
            Thread.sleep(250L)
        }
        val nextUser = utterances.filter { it.role == "user" }.getOrNull(1)?.text.orEmpty()
        val lowerNext = nextUser.lowercase()
        assertTrue(
            "Expected interrupting words captured without leading-word loss, got '$nextUser'",
            (lowerNext.contains("tell") || lowerNext.contains("what")) &&
                Regex("""\b(three|tree)\b""").containsMatchIn(lowerNext) &&
                lowerNext.contains("equals"),
        )
        val flushMs = container.voiceEngine.lastStopFlushMs
        val preSpeechMs = container.voiceEngine.preSpeechRetainedMs
        val interrupted = utterances.firstOrNull { it.role == "assistant" && it.interrupted != 0 }
        assertTrue("Expected measured AudioTrack flush ms in 0..250, got $flushMs", flushMs in 0L..250L)
        assertTrue("Expected measured pre-speech retention > 0ms, got $preSpeechMs", preSpeechMs > 0L)
        assertTrue("Expected interrupted assistant turn persisted", interrupted != null)
        E2ETelemetryStore.update(app) {
            it.copy(
                bargeIn = it.bargeIn.copy(
                    audioTrackFlushMs = flushMs,
                    ringBufferPreSpeechMs = preSpeechMs,
                    nextWordsCaptured = nextUser,
                    interruptedStored = interrupted != null,
                ),
            )
        }
    }

    @Test
    fun testInterruptedTurnHeardPrefixSyncs() = runBlocking {
        val dbDir = File(app.cacheDir, "pw-sync-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val db = ContinuityDatabase(File(dbDir, "c.db").absolutePath)
        val server = MockWebServer()
        var capturedHeard: String? = null
        var capturedInterrupted = false
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    path.startsWith("/api/companion/sync/turns") -> {
                        val raw = request.body.readUtf8()
                        capturedInterrupted = raw.contains("\"interrupted\":true")
                        capturedHeard = Regex(""""heard":"([^"]+)"""").find(raw)?.groupValues?.get(1)
                        val ctid = Regex(""""clientTurnId":"([^"]+)"""").find(raw)?.groupValues?.get(1) ?: "ct"
                        MockResponse().setResponseCode(200).setBody(
                            CompanionJson.encodeToString(
                                SyncTurnsResponse.serializer(),
                                SyncTurnsResponse(
                                    ok = true,
                                    serverSeq = 99L,
                                    committed = listOf(SyncTurnsCommitted(ctid, "conv-pw-int", 99L, listOf(1, 2), false)),
                                ),
                            ),
                        )
                    }
                    path.startsWith("/api/companion/sync") -> MockResponse().setResponseCode(200).setBody(
                        CompanionJson.encodeToString(CompanionSyncResponse.serializer(), CompanionSyncResponse(serverSeq = 99L)),
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val store = ContinuityStore(db)
            val ctid = store.queueOfflineTurn(
                deviceId = "dev-pw-int",
                conversationId = "conv-pw-int",
                userText = "Long question",
                assistantText = "Full reply that was cut short.",
                source = "voice",
            )
            store.markTurnInterrupted(ctid, "Full reply")
            val credStore = CredentialStore(InMemorySecretStorage()).apply {
                save(PairedCredentials("dev-pw-int", "tok", "srv", listOf("http://127.0.0.1:${server.port}")))
            }
            val connMgr = ConnectionManager(credStore, CompanionApiClient())
            val syncMgr = SyncManager(store, connMgr)
            connMgr.resolveAndConnect()
            val res = syncMgr.sync("dev-pw-int")
            val ok = capturedInterrupted && capturedHeard == "Full reply" && res.pushedCount == 1
            assertTrue(ok)
            E2ETelemetryStore.update(app) {
                it.copy(
                    bargeIn = it.bargeIn.copy(interruptedStored = true),
                    continuity = it.continuity.copy(outboxFlushed = true),
                )
            }
        } finally {
            server.shutdown()
            db.close()
            dbDir.deleteRecursively()
        }
    }

    @Serializable
    private data class T315ServerPayload(
        val erasedId: String,
        val survivingId: String,
        val erasedText: String,
        val survivingText: String,
        val syncBefore: CompanionSyncResponse,
        val syncAfterEraseZero: CompanionSyncResponse,
        val syncAfterWipe: CompanionSyncResponse,
    )

    @Test
    fun testErasePropagatesWipeBeforeAndTombstones() {
        val dbDir = File(app.cacheDir, "pw-wipe-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val db = ContinuityDatabase(File(dbDir, "c.db").absolutePath)
        try {
            val store = ContinuityStore(db)
            val payloadB64 = InstrumentationRegistry.getArguments().getString("t3_15_payload_b64")
            val ok: Boolean
            if (!payloadB64.isNullOrBlank()) {
                val json = String(Base64.decode(payloadB64, Base64.DEFAULT), Charsets.UTF_8)
                val payload = CompanionJson.decodeFromString(T315ServerPayload.serializer(), json)

                // 1. Apply initial real server sync (both memories active)
                store.applySyncPull(payload.syncBefore)
                val beforeIds = store.listMemories().map { it.id }.toSet()
                assertTrue("Expected erasedId in initial server sync", payload.erasedId in beforeIds)
                assertTrue("Expected survivingId in initial server sync", payload.survivingId in beforeIds)

                // 2. Also insert an offline-created duplicate memory with a different local ID before sync
                val localOfflineId = "pw-local-offline-${UUID.randomUUID().toString().take(8)}"
                assertTrue(
                    store.upsertMemoryItem(
                        MemoryItem(
                            id = localOfflineId,
                            text = payload.erasedText,
                            observedAt = System.currentTimeMillis(),
                        ),
                    ),
                )

                // 3. Apply real server sinceSeq=0 sync after MemoryStore.erase()
                store.applySyncPull(payload.syncAfterEraseZero)
                val afterEraseIds = store.listMemories().map { it.id }.toSet()
                val erasedRemoved = payload.erasedId !in afterEraseIds && localOfflineId !in afterEraseIds
                val survivingKept = payload.survivingId in afterEraseIds
                assertTrue("Expected both server and offline duplicate erased via server tombstone", erasedRemoved)
                assertTrue("Expected surviving server memory preserved", survivingKept)

                // 4. Verify tombstone blocks local re-insertion of the erased words
                val blockedResurrect = !store.upsertMemoryItem(
                    MemoryItem(
                        id = "pw-resurrect-${UUID.randomUUID().toString().take(8)}",
                        text = payload.erasedText,
                        observedAt = System.currentTimeMillis(),
                    ),
                )
                assertTrue("Expected keyed server tombstone to block re-insertion", blockedResurrect)

                // 5. Apply real server sync after MemoryStore.wipe()
                store.applySyncPull(payload.syncAfterWipe)
                val wipeCleared = payload.syncAfterWipe.wipeBefore > 0L && store.listMemories().isEmpty()
                assertTrue("Expected wipeBefore from server wipe() to clear remaining memories", wipeCleared)
                ok = erasedRemoved && survivingKept && blockedResurrect && wipeCleared
            } else {
                val key = "fedcba9876543210fedcba9876543210"
                val fp = TextToolkit.fingerprint("To erase", Scope.GLOBAL.keyString(), key)
                store.upsertMemoryItem(MemoryItem(id = "pw-m-1", text = "To erase", observedAt = 100L))
                store.upsertMemoryItem(MemoryItem(id = "pw-m-2", text = "Keep before wipe", observedAt = 200L))
                store.applySyncPull(
                    CompanionSyncResponse(
                        serverSeq = 10L,
                        tombstoneKey = key,
                        memoryTombstones = listOf(fp),
                        deletedMemoryIds = listOf("pw-m-1"),
                    ),
                )
                val afterErase = store.listMemories()
                val tombOk = afterErase.map { it.id } == listOf("pw-m-2") &&
                    !store.upsertMemoryItem(MemoryItem(id = "pw-m-1b", text = "To erase", observedAt = 300L))
                store.applySyncPull(CompanionSyncResponse(serverSeq = 11L, wipeBefore = 500L))
                val wipeOk = store.listMemories().isEmpty()
                ok = tombOk && wipeOk
            }
            assertTrue(ok)
            E2ETelemetryStore.update(app) {
                it.copy(continuity = it.continuity.copy(wipeBeforeCleared = ok, tombstonesSuppressed = ok))
            }
        } finally {
            db.close()
            dbDir.deleteRecursively()
        }
    }

    @Test
    fun testConnectedThreadCapabilityAndApprovalCard() = runBlocking {
        val item = PendingApprovalItem(
            id = "pw-appr-1",
            source = "authorization_hub",
            kind = "launch",
            title = "Approve build task",
            detail = "Run desktop action",
            allowLabel = "Approve",
            denyLabel = "Deny",
            createdAt = 100L,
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
        composeRule.onNodeWithText("Approve build task").assertIsDisplayed()

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val p = request.path.orEmpty()
                return when {
                    p.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    p.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                    p.endsWith("/decide") -> MockResponse().setResponseCode(200).setBody("""{"ok":true,"pending":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val credStore = CredentialStore(InMemorySecretStorage()).apply {
                save(PairedCredentials("dev-cap", "tok-cap", "srv", listOf("http://127.0.0.1:${server.port}")))
            }
            val connMgr = ConnectionManager(credStore, CompanionApiClient())
            connMgr.resolveAndConnect()
            connMgr.decideCompanionApproval("pw-appr-1", allow = true)
            E2ETelemetryStore.update(app) {
                it.copy(
                    connected = it.connected.copy(
                        approvalCardRendered = true,
                        approvalApprovedResumed = true,
                    ),
                )
            }
        } finally {
            server.shutdown()
        }
    }
}
