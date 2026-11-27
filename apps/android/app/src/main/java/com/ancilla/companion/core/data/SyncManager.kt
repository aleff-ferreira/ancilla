package com.ancilla.companion.core.data

import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.SyncTurnsCommitted
import com.ancilla.companion.core.model.SyncTurnsRequest
import com.ancilla.companion.core.model.SyncTurnsResponse
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

interface CompanionSyncTransport {
    suspend fun pushTurns(request: SyncTurnsRequest): SyncTurnsResponse
    suspend fun pullSync(sinceSeq: Long, sessionCursor: Long, deviceId: String): CompanionSyncResponse
}

data class SyncResult(
    val pushedCount: Int,
    val pulledServerSeq: Long,
    val pulledUtterances: Int,
    val pulledMemories: Int,
    val committed: List<SyncTurnsCommitted> = emptyList(),
)

class SyncManager(
    private val store: ContinuityStore,
    private val transport: CompanionSyncTransport,
) {
    private val mutex = Mutex()

    @Volatile
    var lastSyncResult: SyncResult? = null
        private set

    @Volatile
    var lastNonEmptyPushCommitted: List<SyncTurnsCommitted> = emptyList()
        private set

    suspend fun sync(deviceId: String): SyncResult = mutex.withLock {
        var sinceSeq = store.getServerSeq()
        var sessionCursor = store.getSessionCursor()

        val pending = store.pendingSyncTurns(deviceId)
        var pushedCount = 0
        var committed = emptyList<SyncTurnsCommitted>()
        if (pending.isNotEmpty()) {
            val pushRes = transport.pushTurns(
                SyncTurnsRequest(
                    deviceId = deviceId,
                    turns = pending,
                ),
            )
            store.markTurnsCommitted(deviceId, pushRes.committed)
            committed = pushRes.committed
            pushedCount = pushRes.committed.size
            if (committed.isNotEmpty()) {
                lastNonEmptyPushCommitted = committed
            }
        }

        var totalUtterances = 0
        var totalMemories = 0
        var pages = 0
        val maxPages = 100
        do {
            val pulled = transport.pullSync(
                sinceSeq = sinceSeq,
                sessionCursor = sessionCursor,
                deviceId = deviceId,
            )
            store.applySyncPull(pulled)
            totalUtterances += pulled.utterances.size
            totalMemories += pulled.memoryItems.size
            pages++

            if (!pulled.hasMore) break
            val nextSeq = maxOf(sinceSeq, pulled.serverSeq, store.getServerSeq())
            val nextSess = maxOf(sessionCursor, pulled.effectiveSessionCursor(), store.getSessionCursor())
            if (nextSeq <= sinceSeq && nextSess <= sessionCursor && pulled.utterances.isEmpty() && pulled.sessionEvents.isEmpty()) {
                break
            }
            sinceSeq = nextSeq
            sessionCursor = nextSess
        } while (pages < maxPages)

        if (committed.isNotEmpty()) {
            lastNonEmptyPushCommitted = committed
        }
        SyncResult(
            pushedCount = pushedCount,
            pulledServerSeq = store.getServerSeq(),
            pulledUtterances = totalUtterances,
            pulledMemories = totalMemories,
            committed = committed,
        ).also { lastSyncResult = it }
    }
}
