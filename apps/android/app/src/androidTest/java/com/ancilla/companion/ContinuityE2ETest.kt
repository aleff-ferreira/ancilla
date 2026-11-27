package com.ancilla.companion

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ancilla.companion.core.assistant.ContextAssembler
import com.ancilla.companion.core.assistant.ProfileDefaults
import com.ancilla.companion.core.assistant.TextToolkit
import com.ancilla.companion.core.assistant.VoicePromptBuilder
import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.data.SyncManager
import com.ancilla.companion.core.model.AssistantCharacter
import com.ancilla.companion.core.model.AssistantProfile
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.Goal
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.model.MemoryItemDelta
import com.ancilla.companion.core.model.MemoryKind
import com.ancilla.companion.core.model.Scope
import com.ancilla.companion.core.model.SyncTurnsCommitted
import com.ancilla.companion.core.model.SyncTurnsResponse
import com.ancilla.companion.core.model.VoiceArchetype
import com.ancilla.companion.core.model.VoiceCharacterConfig
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.InetAddress
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class ContinuityE2ETest {

    private lateinit var app: AncillaApp

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
    }

    private inline fun withIsolatedStore(block: (File, ContinuityDatabase, ContinuityStore) -> Unit) {
        val dir = File(app.cacheDir, "e2e-cont-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val dbPath = File(dir, "continuity.db").absolutePath
        val db = ContinuityDatabase(dbPath)
        try {
            val store = ContinuityStore(db)
            block(dir, db, store)
        } finally {
            db.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun testRoomFts5StoresSyncedEntities() {
        withIsolatedStore { _, db, store ->
            val now = System.currentTimeMillis()
            store.applySyncPull(
                CompanionSyncResponse(
                    serverSeq = 5L,
                    profile = ProfileDefaults.DEFAULT_PROFILE.copy(name = "Ancilla E2E"),
                    memoryItems = listOf(
                        MemoryItemDelta(
                            id = "mem-fts-1",
                            kind = "fact",
                            text = "Spare ceramic mug holds the workshop key.",
                            observedAt = now,
                            lastConfirmedAt = now,
                            createdAt = now,
                            updatedAt = now,
                        ),
                    ),
                    goals = listOf(Goal(id = "g-1", text = "Keep workshop tidy", status = "active", createdAt = 100L, updatedAt = 100L)),
                ),
            )
            val hits = store.searchMemories("ceramic workshop", scopes = listOf(Scope.GLOBAL), nowMs = now, limit = 5)
            val roomTablesOk = db.hasFts5 && store.getProfile().name == "Ancilla E2E" && store.listGoals().size == 1
            val fts5Indexed = hits.any { it.item.id == "mem-fts-1" }
            assertTrue(roomTablesOk)
            assertTrue(fts5Indexed)

            E2ETelemetryStore.update(app) {
                it.copy(continuity = it.continuity.copy(roomTablesOk = roomTablesOk, fts5Indexed = fts5Indexed))
            }
        }
    }

    @Test
    fun testContextAssemblyParity() {
        withIsolatedStore { _, _, store ->
            val now = 1_700_000_000_000L
            store.upsertMemoryItem(
                MemoryItem(
                    id = "mem-pin-1",
                    kind = MemoryKind.constraint,
                    text = "Always build Android with Java 21 toolchain.",
                    pinned = true,
                    observedAt = now - 1000L,
                ),
            )
            val assembled = store.buildLocalContext(
                queryText = "How should I build Android?",
                conversationId = null,
                project = null,
                nowMs = now,
            )
            val parityOk = assembled.text.startsWith(ContextAssembler.OPEN_TAG) &&
                assembled.text.endsWith(ContextAssembler.CLOSE_TAG) &&
                assembled.text.contains("Java 21 toolchain") &&
                assembled.tokens > 0
            assertTrue(parityOk)

            E2ETelemetryStore.update(app) {
                it.copy(continuity = it.continuity.copy(contextParityOk = parityOk))
            }
        }
    }

    @Test
    fun testVoicePromptMirrorPersona() {
        val customProfile = AssistantProfile(
            name = "Nova",
            character = AssistantCharacter(
                callsUser = "Aleff",
                voice = VoiceCharacterConfig(archetype = VoiceArchetype.sharp),
                setupAt = 1_700_000_000_000L,
            ),
        )
        val persona = VoicePromptBuilder.personaFromProfile(customProfile)
        val prompt = VoicePromptBuilder.buildSystemPrompt(persona, lang = "en")
        val mirrorOk = prompt.system.contains("You are Nova") &&
            prompt.system.contains("Aleff") &&
            prompt.system.contains("How you sound:")
        assertTrue(mirrorOk)

        E2ETelemetryStore.update(app) {
            it.copy(continuity = it.continuity.copy(personaMirrorOk = mirrorOk))
        }
    }

    @Test
    fun testOfflineTurnPersistsClientTurnId() {
        withIsolatedStore { _, _, store ->
            val ctid = store.queueOfflineTurn(
                deviceId = "dev-off-1",
                conversationId = "conv-off-1",
                userText = "Remember my offline note.",
                assistantText = "Saved your offline note.",
                source = "voice",
            )
            val pending = store.pendingSyncTurns("dev-off-1")
            assertEquals(1, pending.size)
            assertEquals(ctid, pending.first().clientTurnId)
            val parentSeq = pending.first().parentServerSeq

            E2ETelemetryStore.update(app) {
                it.copy(
                    continuity = it.continuity.copy(
                        offlineClientTurnId = ctid,
                        offlineParentServerSeq = parentSeq,
                    ),
                )
            }
        }
    }

    @Test
    fun testReconnectFlushesOutboxAndReconcilesSeq() = runBlocking {
        withIsolatedStore { _, _, store ->
            val ctid = store.queueOfflineTurn(
                deviceId = "dev-sync-1",
                conversationId = "conv-sync-1",
                userText = "Flush this offline turn.",
                assistantText = "Flushed cleanly.",
                source = "voice",
            )
            val server = MockWebServer()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path.orEmpty()
                    return when {
                        path.startsWith("/api/health") -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                        path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody("""{"lanUrls":[],"tunnelStatus":"inactive"}""")
                        path.startsWith("/api/companion/sync/turns") -> MockResponse().setResponseCode(200).setBody(
                            CompanionJson.encodeToString(
                                SyncTurnsResponse.serializer(),
                                SyncTurnsResponse(
                                    ok = true,
                                    serverSeq = 12L,
                                    committed = listOf(
                                        SyncTurnsCommitted(
                                            clientTurnId = ctid,
                                            conversationId = "conv-sync-1",
                                            serverSeq = 12L,
                                            turnNumbers = listOf(1, 2),
                                            deduplicated = false,
                                        ),
                                    ),
                                ),
                            ),
                        )
                        path.startsWith("/api/companion/sync") -> MockResponse().setResponseCode(200).setBody(
                            CompanionJson.encodeToString(
                                CompanionSyncResponse.serializer(),
                                CompanionSyncResponse(serverSeq = 12L),
                            ),
                        )
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            try {
                val credStore = CredentialStore(InMemorySecretStorage()).apply {
                    save(
                        PairedCredentials(
                            deviceId = "dev-sync-1",
                            deviceToken = "tok-sync-1",
                            serverId = "srv-sync",
                            lanUrls = listOf("http://127.0.0.1:${server.port}"),
                        ),
                    )
                }
                val connMgr = ConnectionManager(credStore, CompanionApiClient())
                val syncMgr = SyncManager(store, connMgr)
                connMgr.resolveAndConnect()
                val res = syncMgr.sync("dev-sync-1")
                val flushed = store.pendingSyncTurns("dev-sync-1").isEmpty() && res.pushedCount == 1
                assertTrue(flushed)
                assertEquals(12L, res.pulledServerSeq)

                E2ETelemetryStore.update(app) {
                    it.copy(
                        continuity = it.continuity.copy(
                            outboxFlushed = flushed,
                            reconciledServerSeq = res.pulledServerSeq,
                        ),
                    )
                }
            } finally {
                server.shutdown()
            }
        }
    }

    @Test
    fun testWipeBeforeClearsLocalAndBlocksOldTurns() {
        withIsolatedStore { _, _, store ->
            val oldTime = 1_000L
            store.upsertMemoryItem(MemoryItem(id = "m-old", text = "Old secret preference", observedAt = oldTime))
            store.queueOfflineTurn("dev-1", "conv-wipe", "Old user msg", "Old reply", originAt = oldTime)
            val wipeAt = 5_000L
            store.applySyncPull(CompanionSyncResponse(serverSeq = 20L, wipeBefore = wipeAt))

            val wiped = store.listMemories().isEmpty() && store.pendingSyncTurns("dev-1").isEmpty()
            store.applySyncPull(
                CompanionSyncResponse(
                    serverSeq = 21L,
                    wipeBefore = wipeAt,
                    memoryItems = listOf(
                        MemoryItemDelta(
                            id = "m-ghost",
                            text = "Ghost memory",
                            observedAt = 2_000L,
                            lastConfirmedAt = 2_000L,
                            createdAt = 2_000L,
                            updatedAt = 2_000L,
                        ),
                    ),
                ),
            )
            val oldTurnBlocked = store.listMemories().isEmpty()
            assertTrue(wiped)
            assertTrue(oldTurnBlocked)

            E2ETelemetryStore.update(app) {
                it.copy(
                    continuity = it.continuity.copy(
                        wipeBeforeCleared = wiped,
                        oldTurnBlocked = oldTurnBlocked,
                    ),
                )
            }
        }
    }

    @Test
    fun testTombstonesSuppressResurfacing() {
        withIsolatedStore { _, _, store ->
            val fp = TextToolkit.fingerprint("Temporary coffee note", Scope.GLOBAL.keyString())
            store.upsertMemoryItem(MemoryItem(id = "m-erase-1", text = "Temporary coffee note", observedAt = 10_000L))
            store.applySyncPull(
                CompanionSyncResponse(
                    serverSeq = 25L,
                    memoryTombstones = listOf(fp),
                    memoryItems = listOf(
                        MemoryItemDelta(
                            id = "m-erase-2",
                            text = "Temporary coffee note",
                            observedAt = 10_000L,
                            lastConfirmedAt = 10_000L,
                            createdAt = 10_000L,
                            updatedAt = 10_000L,
                        ),
                    ),
                ),
            )
            val suppressed = store.listMemories().none { it.id == "m-erase-1" || it.id == "m-erase-2" } &&
                store.searchMemories("coffee", listOf(Scope.GLOBAL), 10_000L).none { it.item.text == "Temporary coffee note" || it.item.id == "m-erase-1" || it.item.id == "m-erase-2" }
            assertTrue(suppressed)

            E2ETelemetryStore.update(app) {
                it.copy(continuity = it.continuity.copy(tombstonesSuppressed = suppressed))
            }
        }
    }

    @Test
    fun testFts5UnicodeAndPunctuationQueries() {
        withIsolatedStore { _, _, store ->
            val now = System.currentTimeMillis()
            store.upsertMemoryItem(
                MemoryItem(
                    id = "m-uni-1",
                    text = "Reunião em São Paulo sobre C++ / Rust e Ação!",
                    observedAt = now,
                ),
            )
            val hits = store.searchMemories("São Paulo \"C++\" (Rust)?!", listOf(Scope.GLOBAL), now, limit = 5)
            val ok = hits.any { it.item.id == "m-uni-1" }
            assertTrue(ok)

            E2ETelemetryStore.update(app) {
                it.copy(continuity = it.continuity.copy(ftsUnicodePunctuationOk = ok))
            }
        }
    }

    @Test
    fun testProcessKillMidSyncPreservesOutbox() = runBlocking {
        withIsolatedStore { dir, _, store ->
            val ctid = store.queueOfflineTurn("dev-kill", "conv-kill", "Before crash", "Reply before crash")
            val dbFile = File(dir, "continuity.db")

            val server = MockWebServer()
            server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
            server.enqueue(MockResponse().setResponseCode(500).setBody("Simulated crash"))
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            try {
                val credStore = CredentialStore(InMemorySecretStorage()).apply {
                    save(PairedCredentials("dev-kill", "tok-kill", "srv", listOf("http://127.0.0.1:${server.port}")))
                }
                val connMgr = ConnectionManager(credStore, CompanionApiClient())
                val syncMgr = SyncManager(store, connMgr)
                connMgr.resolveAndConnect()
                runCatching { syncMgr.sync("dev-kill") }
            } finally {
                server.shutdown()
            }

            val reopenedDb = ContinuityDatabase(dbFile.absolutePath)
            try {
                val reopenedStore = ContinuityStore(reopenedDb)
                val outbox = reopenedStore.pendingSyncTurns("dev-kill")
                val preserved = outbox.any { it.clientTurnId == ctid }
                assertTrue(preserved)
                E2ETelemetryStore.update(app) {
                    it.copy(continuity = it.continuity.copy(midSyncOutboxPreserved = preserved))
                }
            } finally {
                reopenedDb.close()
            }
        }
    }

    @Test
    fun testPartialProfileSafeFallback() {
        val partial = CompanionJson.decodeFromString(AssistantProfile.serializer(), """{"name":"Solo"}""")
        val normalized = ProfileDefaults.normalizeProfile(partial)
        val ok = normalized.name == "Solo" && normalized.contextBudgetTokens > 0 && normalized.communication.tone.isNotBlank()
        assertTrue(ok)
        assertFalse(normalized.name.isBlank())

        E2ETelemetryStore.update(app) {
            it.copy(continuity = it.continuity.copy(partialProfileFallbackOk = ok))
        }
    }
}
