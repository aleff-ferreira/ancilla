package com.ancilla.companion

import android.Manifest
import android.util.Base64
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.ancilla.companion.core.assistant.SecretFilter
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.model.MemoryKind
import com.ancilla.companion.core.model.SyncTurnsRequest
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.VoiceEngineState
import com.ancilla.companion.ui.CompanionContainer
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class CanonicalAcceptanceE2ETest {

    @get:Rule
    val micPermissionRule: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    private lateinit var app: AncillaApp
    private lateinit var container: CompanionContainer

    @Serializable
    private data class PairConfigPayload(
        val serverUrl: String,
        val pairCode: String,
        val deviceName: String = "Android-E2E",
        val convId: String? = null,
    )

    @Serializable
    private data class T404ConfigPayload(
        val secret: String,
        val coffeeMarker: String,
        val ghostMarker: String,
        val erasedId: String? = null,
        val erasedText: String? = null,
    )

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
        container = app.container
    }

    @After
    fun tearDown() {
        container.voiceEngine.audioSource.setTestOverrideMode(false)
        if (container.uiState.value.offlineCallActive) {
            container.toggleVoiceCall()
        } else {
            container.voiceEngine.stopListening()
        }
    }

    private fun <T> decodeArgB64(key: String, deserializer: kotlinx.serialization.DeserializationStrategy<T>): T {
        val raw = InstrumentationRegistry.getArguments().getString(key)
        require(!raw.isNullOrBlank()) { "Missing instrumentation argument: $key" }
        val jsonStr = String(Base64.decode(raw, Base64.DEFAULT), Charsets.UTF_8)
        return CompanionJson.decodeFromString(deserializer, jsonStr)
    }

    private suspend fun waitForEndpointConnected(timeoutMs: Long = 20_000L) {
        val deadline = System.currentTimeMillis() + timeoutMs
        var lastErr: String? = null
        while (System.currentTimeMillis() < deadline) {
            val ep = container.connectionManager.resolveAndConnect()
            if (ep != null) return
            lastErr = container.connectionManager.snapshot.value.lastError
            Thread.sleep(400L)
        }
        error("Timed out waiting for Companion endpoint connectivity: $lastErr")
    }

    @Test
    fun testPairAndBaselineSync() = runBlocking {
        val cfg = decodeArgB64("t4_pair_cfg_b64", PairConfigPayload.serializer())
        container.awaitInitialSync()
        container.eventStreamClient.stop()
        container.nsdDiscovery.stop()
        container.credentialStore.clear()
        container.store.clearAll()
        container.connectionManager.markOffline("Fresh E2E pairing")

        val client = container.connectionManager.clientForPairingUrl(cfg.serverUrl, null)
        var resp: com.ancilla.companion.core.model.PairCompleteResponse? = null
        var lastError: Throwable? = null
        for (attempt in 1..6) {
            try {
                resp = container.apiClient.pairComplete(
                    baseUrl = cfg.serverUrl,
                    client = client,
                    requestBody = com.ancilla.companion.core.model.PairCompleteRequest(
                        pairCode = cfg.pairCode,
                        name = cfg.deviceName,
                    ),
                )
                break
            } catch (t: Throwable) {
                lastError = t
                Thread.sleep(400L)
            }
        }
        val pairedResp = resp ?: throw (lastError ?: IllegalStateException("Pairing failed"))

        val creds = PairedCredentials(
            deviceId = pairedResp.deviceId,
            deviceToken = pairedResp.deviceToken,
            serverId = pairedResp.serverId,
            lanUrls = listOf(cfg.serverUrl),
            remoteUrl = pairedResp.remoteUrl,
            certPinSha256 = pairedResp.certPinSha256,
            pairedAt = System.currentTimeMillis(),
        )
        container.credentialStore.save(creds)
        waitForEndpointConnected()
        container.syncManager.sync(creds.deviceId)

        val baselineCount = if (!cfg.convId.isNullOrBlank()) {
            val utts = container.store.listUtterances(cfg.convId)
            assertTrue("Expected desktop baseline utterances >= 2 in ${cfg.convId}, got ${utts.size}", utts.size >= 2)
            utts.size
        } else {
            0
        }

        E2ETelemetryStore.update(app) {
            if (!cfg.convId.isNullOrBlank()) {
                it.copy(
                    t401 = T401Telemetry(
                        deviceId = creds.deviceId,
                        conversationId = cfg.convId,
                        baselineUtteranceCount = baselineCount,
                    ),
                )
            } else {
                it.copy(
                    t404 = (it.t404 ?: T404Telemetry()).copy(deviceId = creds.deviceId),
                )
            }
        }
    }

    @Test
    fun testT401OfflineVoiceAndBargeIn() {
        val convId = InstrumentationRegistry.getArguments().getString("t401_conv_id")
            ?: E2ETelemetryStore.read(app).t401?.conversationId
            ?: error("Missing t401_conv_id")
        val creds = container.credentialStore.load()
        assertNotNull("Expected paired credentials before offline T4-01 phase", creds)
        val deviceId = creds!!.deviceId

        runBlocking { container.awaitInitialSync() }
        container.eventStreamClient.stop()
        container.voiceWsClient.disconnect()
        container.connectionManager.markOffline("T4-01 airplane mode")
        container.refreshModels()
        container.selectConversation(convId)
        Thread.sleep(250L)

        val storage = container.modelStorage
        assertTrue("Expected offline voice pipeline ready", storage.summary().isVoicePipelineReady)
        val baselineUtts = container.store.listUtterances(convId)
        assertTrue("Expected baseline desktop utterances in $convId", baselineUtts.size >= 2)

        val q1Pcm = E2ESpeechFixture.synthesize16kPcm(storage, "My spare studio key is in the blue ceramic mug.")
        val q2BargePcm = E2ESpeechFixture.synthesize16kPcm(storage, "Tell me what two plus two equals.")

        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()
        assertTrue(container.uiState.value.offlineCallActive)

        // Turn 1: offline voice turn introducing unique detail
        val beforeOfflineTurns = container.voiceMetrics.snapshot.value.offlineTurnCount
        audioSource.injectSilenceMs(350, realtimePace = true)
        audioSource.injectPcm16(q1Pcm, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_200, realtimePace = true)

        val q1Deadline = System.currentTimeMillis() + 60_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < q1Deadline) {
            utterances = container.store.listUtterances(convId)
            if (utterances.size >= baselineUtts.size + 2 &&
                container.voiceMetrics.snapshot.value.offlineTurnCount > beforeOfflineTurns
            ) {
                break
            }
            Thread.sleep(250L)
        }
        assertTrue("Expected offline voice Turn 1 persisted", utterances.size >= baselineUtts.size + 2)
        val offlineEosMs = container.voiceEngine.metrics.value.endOfSpeechAtMs ?: System.currentTimeMillis()
        val offlineLatencyMs = container.voiceMetrics.snapshot.value.offlineLastMs ?: -1L
        assertTrue(offlineLatencyMs >= 0L)

        val settleDeadline = System.currentTimeMillis() + 30_000L
        while (System.currentTimeMillis() < settleDeadline && container.voiceEngine.state.value == VoiceEngineState.SPEAKING) {
            Thread.sleep(150L)
        }

        // Turn 2 + mid-sentence barge-in keeping next user words (Turn 3)
        val bargeBefore = container.voiceMetrics.snapshot.value.bargeInCount
        container.sendUserTextTurn("Explain in four sentences how ocean tides are formed.")
        val speakDeadline = System.currentTimeMillis() + 60_000L
        while (System.currentTimeMillis() < speakDeadline &&
            (container.voiceEngine.state.value != VoiceEngineState.SPEAKING || container.voiceEngine.metrics.value.firstReplyAudioAtMs == null)
        ) {
            Thread.sleep(100L)
        }
        assertEquals(VoiceEngineState.SPEAKING, container.voiceEngine.state.value)
        Thread.sleep(600L)

        audioSource.injectPcm16(q2BargePcm, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_200, realtimePace = true)

        val bargeDeadline = System.currentTimeMillis() + 60_000L
        while (System.currentTimeMillis() < bargeDeadline) {
            utterances = container.store.listUtterances(convId)
            val hasInt = utterances.any { it.role == "assistant" && it.interrupted != 0 }
            val hasAnswer = utterances.size >= baselineUtts.size + 6
            if (hasInt && hasAnswer) break
            Thread.sleep(250L)
        }
        val settle2Deadline = System.currentTimeMillis() + 20_000L
        while (System.currentTimeMillis() < settle2Deadline && container.voiceEngine.state.value == VoiceEngineState.SPEAKING) {
            Thread.sleep(100L)
        }
        assertTrue(container.voiceMetrics.snapshot.value.bargeInCount > bargeBefore)
        val interrupted = utterances.firstOrNull { it.role == "assistant" && it.interrupted != 0 }
        assertNotNull("Expected interrupted assistant turn in $convId", interrupted)
        assertFalse("Expected non-blank heard prefix on interrupted turn", interrupted!!.heard.isNullOrBlank())

        val nextUser = utterances.filter { it.role == "user" }.lastOrNull()?.text.orEmpty()
        val lowerNext = nextUser.lowercase()
        assertTrue(
            "Expected interrupting words captured without leading-word loss, got '$nextUser'",
            (lowerNext.contains("tell") || lowerNext.contains("what")) &&
                Regex("""\b(two|too|to)\b""").containsMatchIn(lowerNext) &&
                lowerNext.contains("equals"),
        )

        container.toggleVoiceCall()
        audioSource.setTestOverrideMode(false)

        val pending = container.store.pendingSyncTurns(deviceId).filter { it.conversationId == convId }
        assertTrue("Expected >= 3 unsynced pending_sync=1 turns in ContinuityStore, got ${pending.size}", pending.size >= 3)
        assertTrue("Expected interrupted turn in pending outbox", pending.any { it.interrupted && !it.heard.isNullOrBlank() })

        E2ETelemetryStore.update(app) {
            val prev = it.t401 ?: T401Telemetry(deviceId = deviceId, conversationId = convId)
            it.copy(
                voice = it.voice.copy(
                    offlineEndOfSpeechMs = offlineEosMs,
                    offlineLatencyMs = offlineLatencyMs,
                ),
                t401 = prev.copy(
                    deviceId = deviceId,
                    conversationId = convId,
                    offlinePendingTurnCount = pending.size,
                    pendingTurnsSnapshot = pending,
                ),
            )
        }
    }

    @Test
    fun testT401DoubleReconnectSync() = runBlocking {
        val creds = container.credentialStore.load()
        assertNotNull("Expected Keystore paired credentials to survive cold restart", creds)
        val deviceId = creds!!.deviceId

        val tel = E2ETelemetryStore.read(app)
        val savedPending = tel.t401?.pendingTurnsSnapshot.orEmpty()
        assertTrue("Expected saved pending turns snapshot from offline phase", savedPending.size >= 3)

        container.awaitInitialSync()
        waitForEndpointConnected()

        if (container.store.pendingSyncTurns(deviceId).isNotEmpty()) {
            container.syncManager.sync(deviceId)
        }
        val firstCommitted = container.syncManager.lastNonEmptyPushCommitted
        assertTrue(
            "Expected 1st reconnect to commit >= ${savedPending.size} turns, got ${firstCommitted.size}",
            firstCommitted.size >= savedPending.size,
        )
        assertTrue(
            "Expected deduplicated=false on 1st reconnect commit",
            firstCommitted.all { !it.deduplicated },
        )
        assertTrue("Expected ContinuityStore outbox empty after 1st reconnect", container.store.pendingSyncTurns(deviceId).isEmpty())

        // 2nd reconnect: replay exact identical SyncTurnsRequest
        val push2 = container.connectionManager.pushTurns(
            SyncTurnsRequest(
                deviceId = deviceId,
                turns = savedPending,
            ),
        )
        assertEquals(savedPending.size, push2.committed.size)
        assertTrue("Expected deduplicated=true on 2nd reconnect replay", push2.committed.all { it.deduplicated })

        E2ETelemetryStore.update(app) {
            val prev = it.t401 ?: T401Telemetry(deviceId = deviceId)
            it.copy(
                t401 = prev.copy(
                    firstReconnectDeduplicatedAllFalse = true,
                    secondReconnectDeduplicatedAllTrue = true,
                ),
            )
        }
    }

    @Test
    fun testT401PullFinalSyncAndSnapshot() = runBlocking {
        val convId = InstrumentationRegistry.getArguments().getString("t401_conv_id")
            ?: E2ETelemetryStore.read(app).t401?.conversationId
            ?: error("Missing t401_conv_id")
        val creds = container.credentialStore.load()!!

        container.awaitInitialSync()
        waitForEndpointConnected()
        container.syncManager.sync(creds.deviceId)

        val finalUtts = container.store.listUtterances(convId).map { u ->
            T401UtteranceSnapshot(
                turn = u.turn,
                role = u.role,
                text = u.text,
                heard = u.heard,
                interrupted = u.interrupted != 0,
            )
        }
        assertTrue("Expected >= 10 utterances in Android ContinuityStore after recall sync, got ${finalUtts.size}", finalUtts.size >= 10)

        E2ETelemetryStore.update(app) {
            val prev = it.t401 ?: T401Telemetry(deviceId = creds.deviceId, conversationId = convId)
            it.copy(t401 = prev.copy(finalUtterances = finalUtts))
        }
    }

    @Test
    fun testT404OfflineSecretAndPreference() {
        val cfg = decodeArgB64("t404_b64", T404ConfigPayload.serializer())
        val creds = container.credentialStore.load()!!
        runBlocking { container.awaitInitialSync() }
        container.eventStreamClient.stop()
        container.nsdDiscovery.stop()
        container.connectionManager.markOffline("T4-04 airplane mode")

        val secretText = "Store my secret ${cfg.secret}"
        val coffeeText = "Remember I prefer ${cfg.coffeeMarker}."

        assertNotNull("Expected SecretFilter to detect sk-ant secret", SecretFilter.looksSecret(secretText))
        val secretInserted = container.store.upsertMemoryItem(
            MemoryItem(
                id = "t404-sec-${UUID.randomUUID().toString().take(8)}",
                kind = MemoryKind.fact,
                text = secretText,
                observedAt = System.currentTimeMillis(),
            ),
        )
        assertFalse("Secret must be blocked locally by SecretFilter/ContinuityStore", secretInserted)

        val coffeeInserted = container.store.upsertMemoryItem(
            MemoryItem(
                id = "t404-cof-${UUID.randomUUID().toString().take(8)}",
                kind = MemoryKind.fact,
                text = coffeeText,
                observedAt = System.currentTimeMillis(),
            ),
        )
        assertTrue("Benign preference must persist locally in ContinuityStore", coffeeInserted)

        val convSecret = "cv_${UUID.randomUUID().toString().replace("-", "").take(16)}"
        val convCoffee = "cv_${UUID.randomUUID().toString().replace("-", "").take(16)}"
        val now = System.currentTimeMillis()
        container.store.queueOfflineTurn(
            deviceId = creds.deviceId,
            conversationId = convSecret,
            userText = secretText,
            assistantText = "Not storing secrets.",
            originAt = now,
        )
        container.store.queueOfflineTurn(
            deviceId = creds.deviceId,
            conversationId = convCoffee,
            userText = coffeeText,
            assistantText = "Noted that you prefer ${cfg.coffeeMarker}.",
            originAt = now + 50L,
        )

        val localMemories = container.store.listMemories()
        assertTrue("Secret must not appear in local memory_items", localMemories.none { it.text.contains(cfg.secret) })
        assertTrue("Benign coffee preference must exist in local memory_items", localMemories.any { it.text.contains(cfg.coffeeMarker) })

        val pendingCount = container.store.pendingSyncTurns(creds.deviceId).size
        assertEquals(2, pendingCount)

        E2ETelemetryStore.update(app) {
            it.copy(
                t404 = T404Telemetry(
                    deviceId = creds.deviceId,
                    secretBlockedLocally = !secretInserted,
                    benignPersistedLocally = coffeeInserted,
                    offlinePendingCount = pendingCount,
                ),
            )
        }
    }

    @Test
    fun testT404SyncPush() = runBlocking {
        val creds = container.credentialStore.load()!!
        container.awaitInitialSync()
        waitForEndpointConnected()
        container.syncManager.sync(creds.deviceId)
        assertTrue("Expected T4-04 offline turns flushed", container.store.pendingSyncTurns(creds.deviceId).isEmpty())
    }

    @Test
    fun testT404PullEraseAndBlockTombstone() = runBlocking {
        val cfg = decodeArgB64("t404_b64", T404ConfigPayload.serializer())
        val creds = container.credentialStore.load()!!
        container.awaitInitialSync()
        waitForEndpointConnected()
        container.syncManager.sync(creds.deviceId)

        val targetText = cfg.erasedText?.takeIf { it.isNotBlank() } ?: "Remember I prefer ${cfg.coffeeMarker}."
        val memories = container.store.listMemories()
        if (!cfg.erasedId.isNullOrBlank()) {
            assertTrue(
                "Expected server-erased memory ${cfg.erasedId} removed from Android ContinuityStore",
                memories.none { it.id == cfg.erasedId },
            )
        }
        assertTrue(
            "Expected erased preference text removed from Android ContinuityStore",
            memories.none { it.text == targetText },
        )
        val coffeeResurrected = container.store.upsertMemoryItem(
            MemoryItem(
                id = "t404-res-cof-${UUID.randomUUID().toString().take(8)}",
                kind = MemoryKind.fact,
                text = targetText,
                observedAt = System.currentTimeMillis(),
            ),
        )
        assertFalse("Erased preference must stay blocked from resurfacing by tombstone", coffeeResurrected)
    }

    @Test
    fun testT404PullEraseWipeAndBlockResurrection() = runBlocking {
        val cfg = decodeArgB64("t404_b64", T404ConfigPayload.serializer())
        val creds = container.credentialStore.load()!!
        container.awaitInitialSync()
        waitForEndpointConnected()
        container.syncManager.sync(creds.deviceId)

        val wipeBefore = container.store.getWipeBefore()
        assertTrue("Expected wipeBefore > 0 in Android ContinuityStore after server wipe", wipeBefore > 0L)
        assertTrue("Expected Android memory mirror cleared after erase() + wipe()", container.store.listMemories().isEmpty())

        val oldTurnResurrected = container.store.upsertMemoryItem(
            MemoryItem(
                id = "t404-res-old-${UUID.randomUUID().toString().take(8)}",
                kind = MemoryKind.fact,
                text = "Remember my old studio badge ${cfg.ghostMarker}.",
                observedAt = maxOf(1L, wipeBefore - 5_000L),
            ),
        )
        assertFalse("Pre-wipe turn must stay blocked by wipeBefore", oldTurnResurrected)

        E2ETelemetryStore.update(app) {
            val prev = it.t404 ?: T404Telemetry(deviceId = creds.deviceId)
            it.copy(
                t404 = prev.copy(
                    mirrorClearedAfterWipe = true,
                    resurrectionBlockedLocally = true,
                ),
            )
        }
    }
}
