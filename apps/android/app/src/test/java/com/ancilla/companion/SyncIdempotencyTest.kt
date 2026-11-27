package com.ancilla.companion

import com.ancilla.companion.core.data.CompanionSyncTransport
import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.data.SyncManager
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSseReducer
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.ConversationMeta
import com.ancilla.companion.core.model.Goal
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.model.MemoryItemDelta
import com.ancilla.companion.core.model.MemoryKind
import com.ancilla.companion.core.model.MemoryStatus
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.Scope
import com.ancilla.companion.core.model.ScopeKind
import com.ancilla.companion.core.model.SessionApprovalView
import com.ancilla.companion.core.model.SessionSummary
import com.ancilla.companion.core.model.SseEnvelope
import com.ancilla.companion.core.model.SyncTurnsCommitted
import com.ancilla.companion.core.model.SyncTurnsRequest
import com.ancilla.companion.core.model.SyncTurnsResponse
import com.ancilla.companion.core.model.UserModelBlock
import com.ancilla.companion.core.model.UtteranceSyncRecord
import com.ancilla.companion.core.model.toPendingApprovalItem
import com.ancilla.companion.core.assistant.TextToolkit
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.time.Instant

class SyncIdempotencyTest {

    private lateinit var db: ContinuityDatabase
    private lateinit var store: ContinuityStore

    @Before
    fun setUp() {
        db = ContinuityDatabase(":memory:")
        store = ContinuityStore(db)
    }

    @After
    fun tearDown() {
        if (::db.isInitialized) db.close()
    }

    @Test
    fun `sqlite bundled enables FTS5 and indexes memories`() {
        assertTrue("Expected BundledSQLiteDriver to enable FTS5", db.hasFts5)
        val now = 1_750_000_000_000L
        assertTrue(
            store.upsertMemoryItem(
                MemoryItem(
                    id = "mem-1",
                    kind = MemoryKind.fact,
                    scope = Scope.GLOBAL,
                    status = MemoryStatus.active,
                    text = "Deploy target is staging-eu-west",
                    observedAt = now,
                ),
            ),
        )
        val hits = store.searchMemories("staging", listOf(Scope.GLOBAL), now)
        assertTrue(hits.any { it.item.id == "mem-1" })
    }

    @Test
    fun `offline turn sync is idempotent and merges ordered with desktop turns`() = runTest {
        val deviceId = "dev-android-1"
        val convId = "conv-shared"

        // Initial desktop turn already synced
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 10L,
                conversations = listOf(ConversationMeta(id = convId, title = "Shared", startedAt = 1000L, updatedAt = 1000L, turns = 2)),
                utterances = listOf(
                    UtteranceSyncRecord(id = 1L, conversationId = convId, turn = 1, role = "user", source = "text", text = "Hi desktop", at = 1000L, serverSeq = 9L),
                    UtteranceSyncRecord(id = 2L, conversationId = convId, turn = 2, role = "assistant", source = "text", text = "Hello!", at = 1001L, serverSeq = 10L),
                ),
            ),
        )

        // Queue offline turn on Android
        val ctid = store.queueOfflineTurn(
            deviceId = deviceId,
            conversationId = convId,
            userText = "Remember code word cobalt",
            assistantText = "Noted offline.",
            heard = "Noted",
            interrupted = true,
            originAt = 2000L,
        )
        assertEquals(1, store.pendingSyncTurns(deviceId).size)

        var pushCalls = 0
        val fakeTransport = object : CompanionSyncTransport {
            override suspend fun pushTurns(request: SyncTurnsRequest): SyncTurnsResponse {
                pushCalls++
                val turn = request.turns.single()
                return SyncTurnsResponse(
                    ok = true,
                    serverSeq = 12L,
                    committed = listOf(
                        SyncTurnsCommitted(
                            clientTurnId = turn.clientTurnId,
                            conversationId = turn.conversationId,
                            serverSeq = 11L,
                            turnNumbers = listOf(3, 4),
                            deduplicated = pushCalls > 1,
                        ),
                    ),
                )
            }

            override suspend fun pullSync(sinceSeq: Long, sessionCursor: Long, deviceId: String): CompanionSyncResponse {
                return CompanionSyncResponse(
                    serverSeq = 13L,
                    utterances = listOf(
                        UtteranceSyncRecord(
                            id = 3L,
                            conversationId = convId,
                            turn = 3,
                            role = "user",
                            source = "voice",
                            text = "Remember code word cobalt",
                            at = 2000L,
                            clientTurnId = ctid,
                            deviceId = deviceId,
                            serverSeq = 11L,
                            originAt = 2000L,
                        ),
                        UtteranceSyncRecord(
                            id = 4L,
                            conversationId = convId,
                            turn = 4,
                            role = "assistant",
                            source = "voice",
                            text = "Noted offline.",
                            heard = "Noted",
                            interrupted = 1,
                            at = 2001L,
                            clientTurnId = ctid,
                            deviceId = deviceId,
                            serverSeq = 11L,
                            originAt = 2000L,
                        ),
                        UtteranceSyncRecord(
                            id = 5L,
                            conversationId = convId,
                            turn = 5,
                            role = "user",
                            source = "text",
                            text = "Desktop follow-up",
                            at = 3000L,
                            serverSeq = 13L,
                        ),
                    ),
                )
            }
        }

        val syncMgr = SyncManager(store, fakeTransport)
        val res1 = syncMgr.sync(deviceId)
        assertEquals(1, res1.pushedCount)
        assertEquals(0, store.pendingSyncTurns(deviceId).size)
        assertEquals(13L, store.getServerSeq())

        // Second sync must not re-push and must not duplicate utterances
        val res2 = syncMgr.sync(deviceId)
        assertEquals(0, res2.pushedCount)

        val merged = store.listUtterances(convId)
        assertEquals(5, merged.size)
        assertEquals(
            listOf("Hi desktop", "Hello!", "Remember code word cobalt", "Noted offline.", "Desktop follow-up"),
            merged.map { it.text },
        )
        assertFalse(merged.any { it.pendingSync })
    }

    @Test
    fun `wipe_before floor, memory tombstones, and deleted sessions block resurrection`() {
        val now = 5_000L
        store.upsertMemoryItem(
            MemoryItem(
                id = "m-old",
                text = "Old secret preference",
                scope = Scope.GLOBAL,
                observedAt = 1_000L,
            ),
        )
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 5L,
                userModelBlocks = listOf(UserModelBlock(blockKey = "k1", title = "Work", content = "Old", updatedAt = 1_000L)),
                sessions = listOf(SessionSummary(id = "sess-1", title = "Desktop 1", updatedAt = 1_000L)),
            ),
        )
        assertEquals(1, store.listMemories().size)
        assertEquals(1, store.listSessions().size)

        // Apply wipe_before = 3000 and delete sess-1
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 6L,
                wipeBefore = 3_000L,
                deletedSessions = listOf("sess-1"),
            ),
        )
        assertEquals(0, store.listMemories().size)
        assertEquals(0, store.listUserModelBlocks().size)
        assertEquals(0, store.listSessions().size)

        // Attempted resurrection of pre-wipe memory, tombstoned memory, and deleted session must be rejected
        val tombText = "Erased memory item"
        val tombFp = TextToolkit.fingerprint(tombText, Scope.GLOBAL.keyString())
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 7L,
                memoryTombstones = listOf(tombFp),
                memoryItems = listOf(
                    MemoryItemDelta(id = "m-prewipe", text = "Zephyr pre-wipe note", observedAt = 2_000L),
                    MemoryItemDelta(id = "m-tomb", text = tombText, observedAt = 4_000L),
                    MemoryItemDelta(id = "m-valid", text = "Aurora valid note", observedAt = 4_500L),
                ),
                sessions = listOf(SessionSummary(id = "sess-1", title = "Resurrected", updatedAt = 4_000L)),
            ),
        )

        val surviving = store.listMemories()
        assertEquals(1, surviving.size)
        assertEquals("m-valid", surviving.single().id)
        assertEquals(0, store.listSessions().size)
        assertTrue(store.searchMemories("Zephyr", listOf(Scope.GLOBAL), 5_000L).isEmpty())
        assertTrue(store.searchMemories("Erased", listOf(Scope.GLOBAL), 5_000L).isEmpty())
        assertTrue(store.searchMemories("Aurora", listOf(Scope.GLOBAL), 5_000L).any { it.item.id == "m-valid" })
    }

    @Test
    fun `pre-push sinceSeq watermark fetches desktop turns created while Android was offline and paginates hasMore`() = runTest {
        val deviceId = "dev-android-2"
        val convId = "conv-watermark"

        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 10L,
                conversations = listOf(ConversationMeta(id = convId, title = "Watermark", startedAt = 1000L, updatedAt = 1000L, turns = 1)),
                utterances = listOf(
                    UtteranceSyncRecord(id = 10L, conversationId = convId, turn = 1, role = "user", source = "text", text = "Baseline", at = 1000L, serverSeq = 10L),
                ),
            ),
        )

        val ctid = store.queueOfflineTurn(
            deviceId = deviceId,
            conversationId = convId,
            userText = "Offline question",
            assistantText = "Offline reply",
            originAt = 2000L,
        )

        val requestedSinceSeqs = ArrayList<Long>()
        val requestedCursors = ArrayList<Long>()

        val transport = object : CompanionSyncTransport {
            override suspend fun pushTurns(request: SyncTurnsRequest): SyncTurnsResponse {
                val turn = request.turns.single()
                return SyncTurnsResponse(
                    ok = true,
                    serverSeq = 13L,
                    committed = listOf(
                        SyncTurnsCommitted(
                            clientTurnId = turn.clientTurnId,
                            conversationId = convId,
                            serverSeq = 13L,
                            turnNumbers = listOf(4),
                            deduplicated = false,
                        ),
                    ),
                )
            }

            override suspend fun pullSync(sinceSeq: Long, sessionCursor: Long, deviceId: String): CompanionSyncResponse {
                requestedSinceSeqs += sinceSeq
                requestedCursors += sessionCursor
                return if (sinceSeq == 10L) {
                    CompanionSyncResponse(
                        serverSeq = 12L,
                        hasMore = true,
                        nextSessionCursor = 5L,
                        utterances = listOf(
                            UtteranceSyncRecord(id = 11L, conversationId = convId, turn = 2, role = "user", source = "text", text = "Desktop 11", at = 1500L, serverSeq = 11L),
                            UtteranceSyncRecord(id = 12L, conversationId = convId, turn = 3, role = "assistant", source = "text", text = "Desktop 12", at = 1501L, serverSeq = 12L),
                        ),
                    )
                } else {
                    CompanionSyncResponse(
                        serverSeq = 13L,
                        hasMore = false,
                        nextSessionCursor = 5L,
                        utterances = listOf(
                            UtteranceSyncRecord(
                                id = 13L,
                                conversationId = convId,
                                turn = 4,
                                role = "user",
                                source = "voice",
                                text = "Offline question",
                                at = 2000L,
                                clientTurnId = ctid,
                                deviceId = deviceId,
                                serverSeq = 13L,
                                originAt = 2000L,
                            ),
                            UtteranceSyncRecord(
                                id = 14L,
                                conversationId = convId,
                                turn = 4,
                                role = "assistant",
                                source = "voice",
                                text = "Offline reply",
                                at = 2001L,
                                clientTurnId = ctid,
                                deviceId = deviceId,
                                serverSeq = 13L,
                                originAt = 2000L,
                            ),
                        ),
                    )
                }
            }
        }

        val res = SyncManager(store, transport).sync(deviceId)
        assertEquals(listOf(10L, 12L), requestedSinceSeqs)
        assertEquals(listOf(0L, 5L), requestedCursors)
        assertEquals(13L, res.pulledServerSeq)
        assertEquals(4, res.pulledUtterances)
        assertEquals(
            listOf("Baseline", "Desktop 11", "Desktop 12", "Offline question", "Offline reply"),
            store.listUtterances(convId).map { it.text },
        )
    }

    @Test
    fun `markTurnsCommitted assigns single-element turnNumbers to both roles and deletes skipped wiped turns`() {
        val deviceId = "dev-1"
        val ctidOk = store.queueOfflineTurn(
            deviceId = deviceId,
            conversationId = "conv-single-turn",
            userText = "Hello",
            assistantText = "World",
            originAt = 1_000L,
        )
        val ctidSkipped = store.queueOfflineTurn(
            deviceId = deviceId,
            conversationId = "conv-wiped",
            userText = "Should be skipped",
            assistantText = "Should be removed",
            originAt = 500L,
        )

        store.markTurnsCommitted(
            deviceId = deviceId,
            committed = listOf(
                SyncTurnsCommitted(
                    clientTurnId = ctidOk,
                    conversationId = "conv-single-turn",
                    serverSeq = 20L,
                    turnNumbers = listOf(1),
                    deduplicated = false,
                ),
                SyncTurnsCommitted(
                    clientTurnId = ctidSkipped,
                    conversationId = "conv-wiped",
                    serverSeq = 20L,
                    turnNumbers = emptyList(),
                    deduplicated = false,
                    skipped = "deleted_or_wiped",
                ),
            ),
        )

        val okTurns = store.listUtterances("conv-single-turn")
        assertEquals(2, okTurns.size)
        assertEquals(listOf(1, 1), okTurns.map { it.turn })
        assertTrue(okTurns.none { it.pendingSync })
        assertEquals(0, store.listUtterances("conv-wiped").size)
        // META_SERVER_SEQ must not advance from markTurnsCommitted alone
        assertEquals(0L, store.getServerSeq())
    }

    @Test
    fun `decodes and applies real M1 CompanionSyncResponse JSON payload`() {
        store.ensureConversation("conv-to-delete", title = "Delete me", nowMs = 1_000L)
        store.ensureConversation("conv-wiped-old", title = "Old conv", nowMs = 500L)

        val m1Json = """
            {
              "serverSeq": 42,
              "hasMore": false,
              "wipeBefore": 0,
              "wipeConversationsBefore": 1000,
              "memoryItems": [
                {
                  "id": "mem-proj-1",
                  "kind": "fact",
                  "scope": { "kind": "project", "key": "ancilla-proj" },
                  "status": "active",
                  "slot": null,
                  "pinned": true,
                  "text": "Gradle staging lives under D:\\android-dev",
                  "basis": "explicit",
                  "confidence": 0.95,
                  "observedAt": 2000,
                  "validFrom": null,
                  "validTo": null,
                  "dueAt": null,
                  "commitment": null,
                  "rev": 1,
                  "createdAt": 2000,
                  "updatedAt": 2000
                }
              ],
              "memoryTombstones": [],
              "userModelBlocks": [],
              "goals": [],
              "conversations": [
                {
                  "id": "conv-to-delete",
                  "title": "",
                  "project": null,
                  "museSession": null,
                  "startedAt": 0,
                  "updatedAt": 0,
                  "turns": 0,
                  "deleted": true
                },
                {
                  "id": "conv-live",
                  "title": "Live Thread",
                  "project": "ancilla-proj",
                  "museSession": "muse-1",
                  "startedAt": 2000,
                  "updatedAt": 2500,
                  "turns": 1,
                  "deleted": false
                }
              ],
              "utterances": [],
              "sessions": [
                {
                  "sessionId": "muse-1",
                  "cwd": "/home/aleff/ancilla",
                  "title": "Muse Session 1",
                  "titleSource": "auto",
                  "turnCount": 2,
                  "modelId": "muse-spark-1.3",
                  "origin": "ancilla",
                  "archived": false,
                  "providerId": "muse",
                  "createdAt": "2026-11-26T16:15:45.834Z",
                  "activityAt": "2026-11-26T16:16:00.125Z",
                  "settled": false,
                  "settledAt": null,
                  "unsettledAt": null
                }
              ],
              "sessionEvents": [
                {
                  "rowid": 77,
                  "sessionId": "muse-1",
                  "seq": 3,
                  "method": "item/completed",
                  "params": { "itemId": "i-1", "ok": true },
                  "at": "2025-11-26T15:44:00.000Z"
                }
              ],
              "deletedSessions": [],
              "nextSessionCursor": 77,
              "pendingApprovals": [
                {
                  "id": "auth_1",
                  "kind": "launch",
                  "title": "Run build",
                  "detail": "Execute script",
                  "allowLabel": "Allow",
                  "denyLabel": "Deny",
                  "createdAt": 2100,
                  "createdTurn": 1
                }
              ],
              "pendingTaskApprovals": [
                {
                  "taskId": "task_9",
                  "title": "Write report",
                  "status": "blocked",
                  "reason": "Needs write permission",
                  "stepId": "step-1",
                  "approvalHash": "hash-abc"
                }
              ],
              "sessionApprovals": [
                {
                  "sessionId": "muse-1",
                  "approvalId": "ap_5",
                  "requirementId": "req_5",
                  "params": {
                    "approvalId": "ap_5",
                    "sessionId": "muse-1",
                    "currentRequirementId": "req_5",
                    "subject": "Run git status",
                    "choices": [
                      { "choiceId": "allow_once", "label": "Allow once" },
                      { "choiceId": "deny_once", "label": "Deny" }
                    ]
                  }
                }
              ]
            }
        """.trimIndent()

        val decoded = CompanionJson.decodeFromString(CompanionSyncResponse.serializer(), m1Json)
        assertEquals(77L, decoded.effectiveSessionCursor())
        val expectedCreatedAt = Instant.parse("2026-11-26T16:15:45.834Z").toEpochMilli()
        val expectedActivityAt = Instant.parse("2026-11-26T16:16:00.125Z").toEpochMilli()
        assertEquals(expectedCreatedAt, decoded.sessions.single().createdAt)
        assertEquals(expectedActivityAt, decoded.sessions.single().activityAt)
        assertNull(decoded.sessions.single().settledAt)
        store.applySyncPull(decoded)

        assertEquals(42L, store.getServerSeq())
        assertEquals(77L, store.getSessionCursor())

        val mem = store.listMemories().single()
        assertEquals(Scope(ScopeKind.project, "ancilla-proj"), mem.scope)

        val convIds = store.listConversations().map { it.id }
        assertEquals(listOf("conv-live"), convIds)

        val sess = store.listSessions().single()
        assertEquals("muse-1", sess.id)
        assertEquals("running", sess.status)
        assertEquals(expectedCreatedAt, sess.createdAt)
        assertEquals(expectedActivityAt, sess.updatedAt)

        val ev = store.listSessionEvents("muse-1").single()
        assertEquals(3L, ev.seq)
        assertTrue(ev.at > 0L)
        assertTrue(ev.paramsJson.contains("i-1"))

        val approvals = store.listPendingApprovals()
        assertEquals(3, approvals.size)
        assertEquals(setOf("authorization_hub", "assistant_task", "muse_session"), approvals.map { it.source }.toSet())
        assertEquals("hash-abc", approvals.first { it.source == "assistant_task" }.approvalHash)
        val museApproval = approvals.first { it.source == "muse_session" }
        assertEquals("Run git status", museApproval.title)
        assertEquals("allow_once", museApproval.allowChoiceId)
        assertEquals("deny_once", museApproval.denyChoiceId)
        assertEquals("Allow once", museApproval.allowLabel)
    }

    @Test
    fun `SessionSummary decodes ISO-8601 and numeric timestamps safely`() {
        val isoJson = """
            {
              "sessionId": "s_iso",
              "cwd": "/repo",
              "title": "ISO Thread",
              "createdAt": "2026-11-26T16:15:45.834Z",
              "activityAt": "2026-11-26T16:16:10.000Z",
              "settledAt": "2026-11-26T16:17:00.000Z",
              "unsettledAt": null,
              "settled": true
            }
        """.trimIndent()
        val iso = CompanionJson.decodeFromString(SessionSummary.serializer(), isoJson)
        assertEquals("s_iso", iso.resolvedId())
        assertEquals(Instant.parse("2026-11-26T16:15:45.834Z").toEpochMilli(), iso.createdAt)
        assertEquals(Instant.parse("2026-11-26T16:16:10.000Z").toEpochMilli(), iso.resolvedUpdatedAt())
        assertEquals(Instant.parse("2026-11-26T16:17:00.000Z").toEpochMilli(), iso.settledAt)
        assertNull(iso.unsettledAt)
        assertEquals("idle", iso.resolvedStatus())

        val numJson = """{"id":"s_num","createdAt":1500,"updatedAt":2500,"status":"running"}"""
        val num = CompanionJson.decodeFromString(SessionSummary.serializer(), numJson)
        assertEquals(1500L, num.createdAt)
        assertEquals(2500L, num.resolvedUpdatedAt())
        assertEquals("running", num.resolvedStatus())
    }

    @Test
    fun `SessionApprovalView extracts subject and offered choice IDs matching server planApproval`() {
        val canonicalJson = """
            {
              "sessionId": "s_1",
              "approvalId": "ap_1",
              "requirementId": "req_1",
              "params": {
                "approvalId": "ap_1",
                "sessionId": "s_1",
                "toolName": "bash",
                "rawArgs": "{\"cmd\":\"npm test\"}",
                "currentRequirementId": "req_1",
                "availableChoices": [
                  { "choiceId": "allow_session", "label": "Allow for session", "decision": "approvedForSession", "scope": "session" },
                  { "choiceId": "allow_once", "label": "Allow once", "decision": "approved", "scope": "once" },
                  { "choiceId": "deny_once", "label": "Deny", "decision": "denied", "scope": "once", "acceptsFeedback": true }
                ],
                "subject": {
                  "kind": "command",
                  "command": "npm test",
                  "workspaceRoot": "/home/aleff/ancilla"
                }
              }
            }
        """.trimIndent()
        val canonical = CompanionJson.decodeFromString(SessionApprovalView.serializer(), canonicalJson)
            .toPendingApprovalItem()
        assertEquals("Allow command in thread", canonical.title)
        assertEquals("npm test", canonical.detail)
        assertEquals("allow_once", canonical.allowChoiceId)
        assertEquals("deny_once", canonical.denyChoiceId)
        assertEquals("Allow once", canonical.allowLabel)
        assertEquals("Deny", canonical.denyLabel)

        val probeJson = """
            {
              "sessionId": "s_real_1",
              "approvalId": "ap_muse_probe",
              "requirementId": "req_probe_1",
              "params": {
                "sessionId": "s_real_1",
                "approvalId": "ap_muse_probe",
                "currentRequirementId": "req_probe_1",
                "subject": "Run git status",
                "choices": [
                  { "choiceId": "allow_once", "label": "Allow once" },
                  { "choiceId": "reject_once", "label": "Reject" }
                ]
              }
            }
        """.trimIndent()
        val probe = CompanionJson.decodeFromString(SessionApprovalView.serializer(), probeJson)
            .toPendingApprovalItem()
        assertEquals("Run git status", probe.title)
        assertEquals("", probe.detail)
        assertEquals("allow_once", probe.allowChoiceId)
        assertEquals("reject_once", probe.denyChoiceId)
        assertEquals("Allow once", probe.allowLabel)
        assertEquals("Reject", probe.denyLabel)

        val fileWriteJson = """
            {
              "sessionId": "s_2",
              "approvalId": "ap_2",
              "params": {
                "subject": { "kind": "fileWrite", "path": "src/App.kt" },
                "availableChoices": [
                  { "choiceId": "approve_once", "label": "Approve" },
                  { "choiceId": "cancel", "label": "Cancel" }
                ]
              }
            }
        """.trimIndent()
        val fileWrite = CompanionJson.decodeFromString(SessionApprovalView.serializer(), fileWriteJson)
            .toPendingApprovalItem()
        assertEquals("Allow file write", fileWrite.title)
        assertEquals("src/App.kt", fileWrite.detail)
        assertEquals("approve_once", fileWrite.allowChoiceId)
        assertEquals("cancel", fileWrite.denyChoiceId)
    }

    @Test
    fun `SseEnvelope decodes and reduces companion-approval and companion-turn events`() {
        val companionApprovalAddJson = """
            {
              "type": "companion-approval",
              "current": {
                "id": "auth_99",
                "kind": "launch",
                "title": "Run build script",
                "detail": "scripts/build-android.ps1",
                "allowLabel": "Allow",
                "denyLabel": "Deny",
                "createdAt": 1795709745000,
                "createdTurn": 4
              },
              "pending": [
                {
                  "id": "auth_99",
                  "kind": "launch",
                  "title": "Run build script",
                  "detail": "scripts/build-android.ps1",
                  "allowLabel": "Allow",
                  "denyLabel": "Deny",
                  "createdAt": 1795709745000,
                  "createdTurn": 4
                }
              ]
            }
        """.trimIndent()
        val addEnv = CompanionJson.decodeFromString(SseEnvelope.serializer(), companionApprovalAddJson)
        assertEquals("companion-approval", addEnv.type)
        assertEquals("auth_99", addEnv.current?.id)
        assertEquals(1, addEnv.pending?.size)

        val museItem = PendingApprovalItem(
            id = "muse:s_1:ap_1",
            source = "muse_session",
            kind = "muse-approval",
            title = "Muse command",
        )
        val afterAdd = CompanionSseReducer.reduce(listOf(museItem), addEnv)
        assertFalse(afterAdd.shouldSync)
        assertEquals(2, afterAdd.pendingApprovals.size)
        assertTrue(afterAdd.pendingApprovals.any { it.id == "auth_99" && it.source == "authorization_hub" })
        assertTrue(afterAdd.pendingApprovals.any { it.id == "muse:s_1:ap_1" })

        val companionApprovalClearJson = """{"type":"companion-approval","current":null,"pending":[]}"""
        val clearEnv = CompanionJson.decodeFromString(SseEnvelope.serializer(), companionApprovalClearJson)
        val afterClear = CompanionSseReducer.reduce(afterAdd.pendingApprovals, clearEnv)
        assertFalse(afterClear.shouldSync)
        assertEquals(listOf("muse:s_1:ap_1"), afterClear.pendingApprovals.map { it.id })

        val companionTurnJson = """
            {
              "type": "companion-turn",
              "conversationId": "conv-voice-1",
              "turn": 3,
              "role": "assistant",
              "serverSeq": 88,
              "source": "voice"
            }
        """.trimIndent()
        val turnEnv = CompanionJson.decodeFromString(SseEnvelope.serializer(), companionTurnJson)
        assertEquals("companion-turn", turnEnv.type)
        assertEquals("conv-voice-1", turnEnv.conversationId)
        assertEquals(3, turnEnv.turn)
        assertEquals("assistant", turnEnv.role)
        assertEquals(88L, turnEnv.serverSeq)
        assertEquals("voice", turnEnv.source)
        val afterTurn = CompanionSseReducer.reduce(afterClear.pendingApprovals, turnEnv)
        assertTrue(afterTurn.shouldSync)
        assertEquals(afterClear.pendingApprovals, afterTurn.pendingApprovals)
    }

    @Test
    fun `keyed companion tombstones and deletedMemoryIds erase local and sinceSeq=0 memories and block resurrection`() {
        val key = "0123456789abcdef0123456789abcdef"
        val erasedText = "Staging vault passcode is saffron-4421"
        val survivingText = "Build machine runs JDK 21"
        val keyedFp = TextToolkit.fingerprint(erasedText, Scope.GLOBAL.keyString(), key)
        val unsaltedFp = TextToolkit.fingerprint(erasedText, Scope.GLOBAL.keyString())
        assertTrue("Keyed HMAC tombstone must differ from unsalted SHA-256", keyedFp != unsaltedFp)

        // Seed both a server-synced memory and an offline-created duplicate with a distinct local ID
        store.upsertMemoryItem(
            MemoryItem(
                id = "mem-srv-1",
                text = erasedText,
                observedAt = 1_000L,
            ),
        )
        store.upsertMemoryItem(
            MemoryItem(
                id = "mem-local-offline",
                text = erasedText,
                observedAt = 1_500L,
            ),
        )
        store.upsertMemoryItem(
            MemoryItem(
                id = "mem-srv-keep",
                text = survivingText,
                observedAt = 2_000L,
            ),
        )
        store.upsertMemoryItem(
            MemoryItem(
                id = "mem-srv-by-id",
                text = "Different phrasing erased by id on sinceSeq=0",
                observedAt = 2_500L,
            ),
        )
        assertEquals(4, store.listMemories().size)

        // Simulate real server sinceSeq=0 sync after erase (memoryItems omits deleted rows; tombstoneKey + memoryTombstones + deletedMemoryIds carry the erasure)
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 20L,
                tombstoneKey = key,
                memoryTombstones = listOf(keyedFp),
                deletedMemoryIds = listOf("mem-srv-1", "mem-srv-by-id"),
                memoryItems = listOf(
                    MemoryItemDelta(
                        id = "mem-srv-keep",
                        text = survivingText,
                        observedAt = 2_000L,
                        lastConfirmedAt = 2_000L,
                        createdAt = 2_000L,
                        updatedAt = 2_000L,
                    ),
                ),
            ),
        )

        val afterErase = store.listMemories()
        assertEquals(listOf("mem-srv-keep"), afterErase.map { it.id })

        // Resurrection via local upsert or stale sync delta must be blocked by stored keyed tombstone
        assertFalse(
            store.upsertMemoryItem(
                MemoryItem(
                    id = "mem-resurrect-local",
                    text = erasedText,
                    observedAt = 3_000L,
                ),
            ),
        )
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 21L,
                memoryItems = listOf(
                    MemoryItemDelta(
                        id = "mem-resurrect-sync",
                        text = erasedText,
                        observedAt = 3_000L,
                        lastConfirmedAt = 3_000L,
                        createdAt = 3_000L,
                        updatedAt = 3_000L,
                    ),
                ),
            ),
        )
        assertEquals(listOf("mem-srv-keep"), store.listMemories().map { it.id })
    }

    @Test
    fun `lastNonEmptyPushCommitted is preserved when pullSync throws after pushTurns commits`() = runTest {
        val deviceId = "dev-partial-fail"
        val convId = "conv-partial-fail"
        val ctid = store.queueOfflineTurn(
            deviceId = deviceId,
            conversationId = convId,
            userText = "Remember key phrase amber",
            assistantText = "Noted amber.",
            originAt = 10_000L,
        )

        val transport = object : CompanionSyncTransport {
            override suspend fun pushTurns(request: SyncTurnsRequest): SyncTurnsResponse {
                val turn = request.turns.single()
                return SyncTurnsResponse(
                    ok = true,
                    serverSeq = 55L,
                    committed = listOf(
                        SyncTurnsCommitted(
                            clientTurnId = turn.clientTurnId,
                            conversationId = turn.conversationId,
                            serverSeq = 55L,
                            turnNumbers = listOf(1),
                            deduplicated = false,
                        ),
                    ),
                )
            }

            override suspend fun pullSync(sinceSeq: Long, sessionCursor: Long, deviceId: String): CompanionSyncResponse {
                throw java.io.IOException("Simulated pullSync failure after push commit")
            }
        }

        val syncMgr = SyncManager(store, transport)
        var caught: Throwable? = null
        try {
            syncMgr.sync(deviceId)
        } catch (t: Throwable) {
            caught = t
        }
        assertTrue("Expected IOException from pullSync", caught is java.io.IOException)
        assertTrue("Pending outbox should be marked committed", store.pendingSyncTurns(deviceId).isEmpty())
        assertEquals(1, syncMgr.lastNonEmptyPushCommitted.size)
        assertEquals(ctid, syncMgr.lastNonEmptyPushCommitted.single().clientTurnId)
    }

    @Test
    fun `applySyncPull reconciles server-deleted goals and erased userModelBlocks`() {
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 10L,
                goals = listOf(
                    Goal(id = "goal-1", text = "Confidential goal", priority = 50, status = "active", createdAt = 100L, updatedAt = 100L),
                ),
                userModelBlocks = listOf(
                    UserModelBlock(blockKey = "identity", title = "Identity", content = "Sensitive user medical note", updatedAt = 100L),
                    UserModelBlock(blockKey = "preferences", title = "Preferences", content = "Dark mode", updatedAt = 100L),
                ),
            ),
        )
        assertEquals(1, store.listGoals().size)
        assertEquals(2, store.listUserModelBlocks().size)

        // Server deletes goal-1 (empty goals) and deletes identity block (only preferences remains)
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 11L,
                goals = emptyList(),
                userModelBlocks = listOf(
                    UserModelBlock(blockKey = "preferences", title = "Preferences", content = "Dark mode", updatedAt = 200L),
                ),
            ),
        )
        assertTrue("Deleted goal must be removed when sync.goals is empty", store.listGoals().isEmpty())
        assertEquals(listOf("preferences"), store.listUserModelBlocks().map { it.blockKey })

        // Server deletes remaining userModelBlocks (empty userModelBlocks)
        store.applySyncPull(
            CompanionSyncResponse(
                serverSeq = 12L,
                goals = emptyList(),
                userModelBlocks = emptyList(),
            ),
        )
        assertTrue("Erased user_model_blocks must be removed when sync.userModelBlocks is empty", store.listUserModelBlocks().isEmpty())
    }
}
