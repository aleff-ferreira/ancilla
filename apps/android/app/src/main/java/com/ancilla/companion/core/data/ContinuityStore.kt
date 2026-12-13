package com.ancilla.companion.core.data

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.SQLiteStatement
import androidx.sqlite.execSQL
import com.ancilla.companion.core.assistant.ContextAssembler
import com.ancilla.companion.core.assistant.MemoryRanker
import com.ancilla.companion.core.assistant.ProfileDefaults
import com.ancilla.companion.core.assistant.SecretFilter
import com.ancilla.companion.core.assistant.TextToolkit
import com.ancilla.companion.core.model.AssembledContext
import com.ancilla.companion.core.model.AssistantProfile
import com.ancilla.companion.core.model.Basis
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.ConversationMeta
import com.ancilla.companion.core.model.Goal
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.model.MemoryItemDelta
import com.ancilla.companion.core.model.MemoryKind
import com.ancilla.companion.core.model.MemoryStatus
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.RetrievalQuery
import com.ancilla.companion.core.model.Scope
import com.ancilla.companion.core.model.ScopeKind
import com.ancilla.companion.core.model.SessionEventDelta
import com.ancilla.companion.core.model.SessionSummary
import com.ancilla.companion.core.model.SyncTurnInput
import com.ancilla.companion.core.model.SyncTurnsCommitted
import com.ancilla.companion.core.model.UserModelBlock
import com.ancilla.companion.core.model.UtteranceRecord
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import java.util.UUID
import kotlin.math.abs

class ContinuityStore(private val db: ContinuityDatabase) {

    fun getServerSeq(): Long = getMetaLong(META_SERVER_SEQ, 0L)
    fun getSessionCursor(): Long = getMetaLong(META_SESSION_CURSOR, 0L)
    fun getWipeBefore(): Long = getMetaLong(META_WIPE_BEFORE, 0L)

    fun isAutoReconnectEnabled(): Boolean = db.read { conn ->
        readMetaString(conn, META_AUTO_RECONNECT)?.toBooleanStrictOrNull() ?: true
    }

    fun setAutoReconnectEnabled(enabled: Boolean) {
        db.transaction { conn ->
            writeMeta(conn, META_AUTO_RECONNECT, enabled.toString())
        }
    }

    private fun getMetaLong(key: String, defaultValue: Long): Long = db.read { conn ->
        readMetaLong(conn, key, defaultValue)
    }

    private fun readMetaLong(conn: SQLiteConnection, key: String, defaultValue: Long): Long {
        conn.prepare("SELECT value FROM companion_meta WHERE key = ?").use { stmt ->
            stmt.bindText(1, key)
            if (stmt.step()) {
                return stmt.getText(0).toLongOrNull() ?: defaultValue
            }
        }
        return defaultValue
    }

    private fun readMetaString(conn: SQLiteConnection, key: String): String? {
        conn.prepare("SELECT value FROM companion_meta WHERE key = ?").use { stmt ->
            stmt.bindText(1, key)
            if (stmt.step()) {
                return stmt.getText(0)
            }
        }
        return null
    }

    private fun writeMeta(conn: SQLiteConnection, key: String, value: String) {
        conn.prepare(
            "INSERT INTO companion_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ).use { stmt ->
            stmt.bindText(1, key)
            stmt.bindText(2, value)
            stmt.step()
        }
    }

    fun getProfile(): AssistantProfile = db.read { conn ->
        conn.prepare("SELECT json FROM assistant_profile WHERE id = ?").use { stmt ->
            stmt.bindText(1, ProfileDefaults.ASSISTANT_ID)
            if (stmt.step()) {
                return@read try {
                    ProfileDefaults.normalizeProfile(
                        CompanionJson.decodeFromString(AssistantProfile.serializer(), stmt.getText(0)),
                    )
                } catch (_: Throwable) {
                    ProfileDefaults.DEFAULT_PROFILE
                }
            }
        }
        ProfileDefaults.DEFAULT_PROFILE
    }

    fun saveProfile(profile: AssistantProfile) {
        val normalized = ProfileDefaults.normalizeProfile(profile)
        val json = CompanionJson.encodeToString(AssistantProfile.serializer(), normalized)
        db.transaction { conn ->
            upsertProfile(conn, normalized, json)
        }
    }

    private fun upsertProfile(conn: SQLiteConnection, profile: AssistantProfile, json: String? = null) {
        val raw = json ?: CompanionJson.encodeToString(AssistantProfile.serializer(), profile)
        conn.prepare(
            "INSERT INTO assistant_profile (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        ).use { stmt ->
            stmt.bindText(1, ProfileDefaults.ASSISTANT_ID)
            stmt.bindText(2, raw)
            stmt.bindLong(3, profile.updatedAt)
            stmt.step()
        }
    }

    fun listGoals(): List<Goal> = db.read { conn ->
        val out = ArrayList<Goal>()
        conn.prepare(
            "SELECT id, text, priority, status, created_at, updated_at FROM assistant_goals ORDER BY priority DESC, created_at ASC",
        ).use { stmt ->
            while (stmt.step()) {
                out += Goal(
                    id = stmt.getText(0),
                    text = stmt.getText(1),
                    priority = stmt.getLong(2).toInt(),
                    status = stmt.getText(3),
                    createdAt = stmt.getLong(4),
                    updatedAt = stmt.getLong(5),
                )
            }
        }
        out
    }

    fun listUserModelBlocks(): List<UserModelBlock> = db.read { conn ->
        readUserModelBlocks(conn)
    }

    private fun readUserModelBlocks(conn: SQLiteConnection): List<UserModelBlock> {
        val out = ArrayList<UserModelBlock>()
        conn.prepare(
            "SELECT block_key, title, content, pinned, confidence, observation_count, session_count, updated_at FROM user_model_blocks ORDER BY block_key ASC",
        ).use { stmt ->
            while (stmt.step()) {
                out += UserModelBlock(
                    blockKey = stmt.getText(0),
                    title = stmt.getText(1),
                    content = stmt.getText(2),
                    pinned = stmt.getLong(3) != 0L,
                    confidence = stmt.getDouble(4),
                    observationCount = stmt.getLong(5).toInt(),
                    sessionCount = stmt.getLong(6).toInt(),
                    updatedAt = stmt.getLong(7),
                )
            }
        }
        return out
    }

    fun listMemories(includeDeleted: Boolean = false): List<MemoryItem> = db.read { conn ->
        val sql = if (includeDeleted) {
            "SELECT id, assistant_id, kind, scope_kind, scope_key, status, slot, pinned, text, basis, confidence, observed_at, valid_from, valid_to, due_at, commitment, revalidate_after_ms, last_confirmed_at, superseded_by, rev, identifiers, digest, created_at, updated_at FROM memory_items ORDER BY updated_at DESC"
        } else {
            "SELECT id, assistant_id, kind, scope_kind, scope_key, status, slot, pinned, text, basis, confidence, observed_at, valid_from, valid_to, due_at, commitment, revalidate_after_ms, last_confirmed_at, superseded_by, rev, identifiers, digest, created_at, updated_at FROM memory_items WHERE status != 'deleted' ORDER BY updated_at DESC"
        }
        val out = ArrayList<MemoryItem>()
        conn.prepare(sql).use { stmt ->
            while (stmt.step()) {
                out += readMemoryItem(stmt)
            }
        }
        out
    }

    fun upsertMemoryItem(item: MemoryItem): Boolean = db.transaction { conn ->
        val wipeBefore = readMetaLong(conn, META_WIPE_BEFORE, 0L)
        if (item.observedAt <= wipeBefore && item.status != MemoryStatus.deleted) {
            return@transaction false
        }
        if (item.status != MemoryStatus.deleted && SecretFilter.looksSecret(item.text) != null) {
            return@transaction false
        }
        if (item.status != MemoryStatus.deleted && isItemTombstoned(conn, item.text, item.scope.keyString())) {
            return@transaction false
        }
        writeMemoryItem(conn, item)
        true
    }

    fun searchMemories(queryText: String, scopes: List<Scope>, nowMs: Long, limit: Int = 20): List<MemoryRanker.Hit> {
        return db.read { conn ->
            val hits = LinkedHashMap<String, MemoryRanker.Hit>()
            val visibleKeys = scopes.map { it.keyString() }.toSet()

            // 1. FTS5 search when available
            val ftsQuery = buildFtsQuery(queryText)
            if (db.hasFts5 && ftsQuery != null) {
                try {
                    val rawMatches = ArrayList<Pair<String, Double>>()
                    conn.prepare(
                        "SELECT ref, bm25(memory_fts) AS rank FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rank LIMIT 40",
                    ).use { stmt ->
                        stmt.bindText(1, ftsQuery)
                        while (stmt.step()) {
                            rawMatches += stmt.getText(0) to abs(stmt.getDouble(1))
                        }
                    }
                    if (rawMatches.isNotEmpty()) {
                        val maxRank = rawMatches.maxOf { it.second }.coerceAtLeast(1e-6)
                        for ((id, rank) in rawMatches) {
                            val item = readMemoryItemById(conn, id) ?: continue
                            if (item.status == MemoryStatus.deleted || item.scope.keyString() !in visibleKeys) continue
                            val lexical = (1.0 - (rank / (maxRank + 1.0))).coerceIn(0.2, 1.0)
                            hits[item.id] = MemoryRanker.Hit(item = item, lexical = lexical)
                        }
                    }
                } catch (_: Throwable) {
                    // Fall back to lexical scan below
                }
            }

            // 2. Always-on + lexical fallback scan across non-deleted items
            val qTokens = TextToolkit.tokenSet(queryText)
            conn.prepare(
                "SELECT id, assistant_id, kind, scope_kind, scope_key, status, slot, pinned, text, basis, confidence, observed_at, valid_from, valid_to, due_at, commitment, revalidate_after_ms, last_confirmed_at, superseded_by, rev, identifiers, digest, created_at, updated_at FROM memory_items WHERE status != 'deleted'",
            ).use { stmt ->
                while (stmt.step()) {
                    val item = readMemoryItem(stmt)
                    if (item.scope.keyString() !in visibleKeys) continue
                    val existing = hits[item.id]
                    if (existing != null) continue
                    val overlap = if (qTokens.isNotEmpty()) {
                        TextToolkit.containment(qTokens, TextToolkit.tokenSet(item.text))
                    } else {
                        0.0
                    }
                    val alwaysOn = item.pinned ||
                        item.kind == MemoryKind.constraint ||
                        item.kind == MemoryKind.working ||
                        MemoryRanker.isDueSoon(item, nowMs)
                    if (overlap > 0.0 || alwaysOn) {
                        hits[item.id] = MemoryRanker.Hit(item = item, lexical = overlap)
                    }
                }
            }

            hits.values.take(limit * 3)
        }
    }

    fun buildLocalContext(
        queryText: String,
        conversationId: String?,
        project: String?,
        nowMs: Long = System.currentTimeMillis(),
    ): AssembledContext {
        val profile = getProfile()
        val goals = listGoals()
        val userModelBlocks = listUserModelBlocks()
        val scopes = MemoryRanker.visibleScopes(project = project, thread = conversationId)
        val hits = searchMemories(queryText, scopes, nowMs)
        val query = RetrievalQuery(
            text = queryText,
            scopes = scopes,
            now = nowMs,
            budgetTokens = profile.contextBudgetTokens,
            limit = 16,
        )
        val ranked = MemoryRanker.rankMemories(query, hits)
        val userModelLines = ContextAssembler.projectUserModelSlice(
            userModelBlocks,
            profile.contextBudgetTokens,
            nowMs,
        )
        return ContextAssembler.assembleContext(
            ContextAssembler.AssembleInput(
                profile = profile,
                goals = goals,
                ranked = ranked,
                query = query,
                asksMemory = MemoryRanker.asksAboutMemory(queryText),
                broad = MemoryRanker.asksForEverything(queryText),
                userModelLines = userModelLines,
            ),
        )
    }

    fun ensureConversation(
        conversationId: String,
        title: String = "",
        project: String? = null,
        museSession: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): ConversationMeta = db.transaction { conn ->
        upsertConversation(
            conn,
            ConversationMeta(
                id = conversationId,
                title = title,
                project = project,
                museSession = museSession,
                startedAt = nowMs,
                updatedAt = nowMs,
                turns = 0,
            ),
        )
        readConversationById(conn, conversationId)!!
    }

    fun listConversations(): List<ConversationMeta> = db.read { conn ->
        val out = ArrayList<ConversationMeta>()
        conn.prepare(
            "SELECT id, title, project, muse_session, started_at, updated_at, turns FROM conversations ORDER BY updated_at DESC",
        ).use { stmt ->
            while (stmt.step()) {
                out += ConversationMeta(
                    id = stmt.getText(0),
                    title = stmt.getText(1),
                    project = stmt.getTextOrNull(2),
                    museSession = stmt.getTextOrNull(3),
                    startedAt = stmt.getLong(4),
                    updatedAt = stmt.getLong(5),
                    turns = stmt.getLong(6).toInt(),
                )
            }
        }
        out
    }

    fun listUtterances(conversationId: String): List<UtteranceRecord> = db.read { conn ->
        val out = ArrayList<UtteranceRecord>()
        conn.prepare(
            """
            SELECT COALESCE(remote_id, local_id), conversation_id, turn, role, source, text, heard, interrupted, at,
                   client_turn_id, device_id, parent_server_seq, server_seq, origin_at, pending_sync, deleted_at
            FROM utterances
            WHERE conversation_id = ? AND deleted_at IS NULL
            ORDER BY
                CASE WHEN server_seq IS NOT NULL THEN 0 ELSE 1 END ASC,
                COALESCE(server_seq, 0) ASC,
                turn ASC,
                COALESCE(origin_at, at) ASC,
                local_id ASC
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindText(1, conversationId)
            while (stmt.step()) {
                out += UtteranceRecord(
                    id = stmt.getLong(0),
                    conversationId = stmt.getText(1),
                    turn = stmt.getLong(2).toInt(),
                    role = stmt.getText(3),
                    source = stmt.getText(4),
                    text = stmt.getText(5),
                    heard = stmt.getTextOrNull(6),
                    interrupted = stmt.getLong(7).toInt(),
                    at = stmt.getLong(8),
                    clientTurnId = stmt.getTextOrNull(9),
                    deviceId = stmt.getTextOrNull(10),
                    parentServerSeq = stmt.getLongOrNull(11),
                    serverSeq = stmt.getLongOrNull(12),
                    originAt = stmt.getLongOrNull(13),
                    pendingSync = stmt.getLong(14) != 0L,
                    deletedAt = stmt.getLongOrNull(15),
                )
            }
        }
        out
    }

    fun queueOfflineTurn(
        deviceId: String,
        conversationId: String,
        userText: String,
        assistantText: String,
        source: String = "voice",
        heard: String? = null,
        interrupted: Boolean = false,
        project: String? = null,
        title: String? = null,
        museSessionId: String? = null,
        originAt: Long = System.currentTimeMillis(),
        clientTurnId: String = UUID.randomUUID().toString(),
    ): String = db.transaction { conn ->
        val parentSeq = readMetaLong(conn, META_SERVER_SEQ, 0L)
        upsertConversation(
            conn,
            ConversationMeta(
                id = conversationId,
                title = title ?: userText.take(60),
                project = project,
                museSession = museSessionId,
                startedAt = originAt,
                updatedAt = originAt,
                turns = 0,
            ),
        )
        val nextTurn = nextTurnNumber(conn, conversationId)
        insertLocalUtterance(
            conn = conn,
            conversationId = conversationId,
            turn = nextTurn,
            role = "user",
            source = source,
            text = userText,
            heard = null,
            interrupted = 0,
            at = originAt,
            clientTurnId = clientTurnId,
            deviceId = deviceId,
            parentServerSeq = parentSeq,
            originAt = originAt,
            pendingSync = 1,
        )
        insertLocalUtterance(
            conn = conn,
            conversationId = conversationId,
            turn = nextTurn + 1,
            role = "assistant",
            source = source,
            text = assistantText,
            heard = heard,
            interrupted = if (interrupted) 1 else 0,
            at = originAt + 1L,
            clientTurnId = clientTurnId,
            deviceId = deviceId,
            parentServerSeq = parentSeq,
            originAt = originAt,
            pendingSync = 1,
        )
        conn.prepare("UPDATE conversations SET updated_at = ?, turns = ? WHERE id = ?").use { stmt ->
            stmt.bindLong(1, originAt)
            stmt.bindLong(2, (nextTurn + 1).toLong())
            stmt.bindText(3, conversationId)
            stmt.step()
        }
        clientTurnId
    }

    fun markTurnInterrupted(clientTurnId: String, heard: String): Unit = db.transaction { conn ->
        conn.prepare(
            "UPDATE utterances SET interrupted = 1, heard = ? WHERE client_turn_id = ? AND role = 'assistant'",
        ).use { stmt ->
            stmt.bindText(1, heard)
            stmt.bindText(2, clientTurnId)
            stmt.step()
        }
    }

    fun pendingSyncTurns(deviceId: String): List<SyncTurnInput> = db.read { conn ->
        val rows = LinkedHashMap<String, MutableList<UtteranceRecord>>()
        conn.prepare(
            """
            SELECT local_id, conversation_id, turn, role, source, text, heard, interrupted, at,
                   client_turn_id, device_id, parent_server_seq, server_seq, origin_at
            FROM utterances
            WHERE pending_sync = 1 AND deleted_at IS NULL AND device_id = ? AND client_turn_id IS NOT NULL
            ORDER BY COALESCE(origin_at, at) ASC, local_id ASC
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindText(1, deviceId)
            while (stmt.step()) {
                val ctid = stmt.getText(9)
                val list = rows.getOrPut(ctid) { ArrayList() }
                list += UtteranceRecord(
                    id = stmt.getLong(0),
                    conversationId = stmt.getText(1),
                    turn = stmt.getLong(2).toInt(),
                    role = stmt.getText(3),
                    source = stmt.getText(4),
                    text = stmt.getText(5),
                    heard = stmt.getTextOrNull(6),
                    interrupted = stmt.getLong(7).toInt(),
                    at = stmt.getLong(8),
                    clientTurnId = ctid,
                    deviceId = stmt.getTextOrNull(10),
                    parentServerSeq = stmt.getLongOrNull(11),
                    serverSeq = stmt.getLongOrNull(12),
                    originAt = stmt.getLongOrNull(13),
                    pendingSync = true,
                )
            }
        }

        val out = ArrayList<SyncTurnInput>()
        for ((ctid, pair) in rows) {
            val conv = readConversationById(conn, pair.first().conversationId)
            val userRow = pair.firstOrNull { it.role == "user" }
            val assistantRow = pair.firstOrNull { it.role == "assistant" }
            if (userRow == null && assistantRow == null) continue
            val first = userRow ?: assistantRow!!
            out += SyncTurnInput(
                clientTurnId = ctid,
                conversationId = first.conversationId,
                project = conv?.project,
                title = conv?.title?.ifBlank { null },
                museSessionId = conv?.museSession,
                parentServerSeq = first.parentServerSeq ?: 0L,
                originAt = first.originAt ?: first.at,
                userText = userRow?.text.orEmpty(),
                assistantText = assistantRow?.text.orEmpty(),
                heard = assistantRow?.heard,
                interrupted = (assistantRow?.interrupted ?: 0) != 0,
            )
        }
        out
    }

    fun markTurnsCommitted(
        deviceId: String,
        committed: List<SyncTurnsCommitted>,
        @Suppress("UNUSED_PARAMETER") responseServerSeq: Long = 0L,
    ) {
        if (committed.isEmpty()) return
        db.transaction { conn ->
            for (c in committed) {
                if (c.skipped != null) {
                    conn.prepare(
                        "DELETE FROM utterances WHERE device_id = ? AND client_turn_id = ?",
                    ).use { stmt ->
                        stmt.bindText(1, deviceId)
                        stmt.bindText(2, c.clientTurnId)
                        stmt.step()
                    }
                    continue
                }
                val userTurn = c.turnNumbers.firstOrNull()
                val assistantTurn = c.turnNumbers.getOrNull(1) ?: c.turnNumbers.firstOrNull()
                if (userTurn != null) {
                    conn.prepare(
                        "UPDATE utterances SET pending_sync = 0, server_seq = ?, turn = ? WHERE device_id = ? AND client_turn_id = ? AND role = 'user'",
                    ).use { stmt ->
                        stmt.bindLong(1, c.serverSeq)
                        stmt.bindLong(2, userTurn.toLong())
                        stmt.bindText(3, deviceId)
                        stmt.bindText(4, c.clientTurnId)
                        stmt.step()
                    }
                }
                if (assistantTurn != null) {
                    conn.prepare(
                        "UPDATE utterances SET pending_sync = 0, server_seq = ?, turn = ? WHERE device_id = ? AND client_turn_id = ? AND role = 'assistant'",
                    ).use { stmt ->
                        stmt.bindLong(1, c.serverSeq)
                        stmt.bindLong(2, assistantTurn.toLong())
                        stmt.bindText(3, deviceId)
                        stmt.bindText(4, c.clientTurnId)
                        stmt.step()
                    }
                }
                conn.prepare(
                    "UPDATE utterances SET pending_sync = 0, server_seq = COALESCE(server_seq, ?) WHERE device_id = ? AND client_turn_id = ?",
                ).use { stmt ->
                    stmt.bindLong(1, c.serverSeq)
                    stmt.bindText(2, deviceId)
                    stmt.bindText(3, c.clientTurnId)
                    stmt.step()
                }
            }
        }
    }

    fun applySyncPull(sync: CompanionSyncResponse) {
        db.transaction { conn ->
            val localWipeBefore = readMetaLong(conn, META_WIPE_BEFORE, 0L)
            val effectiveWipeBefore = maxOf(localWipeBefore, sync.wipeBefore)

            // 1. Enforce wipe_before floor first
            if (sync.wipeBefore > localWipeBefore) {
                conn.execSQL("DELETE FROM memory_items")
                if (db.hasFts5) {
                    conn.execSQL("DELETE FROM memory_fts")
                }
                conn.execSQL("DELETE FROM user_model_blocks")
                conn.execSQL("DELETE FROM memory_tombstones")
                conn.prepare(
                    "DELETE FROM utterances WHERE COALESCE(origin_at, at) <= ? AND pending_sync = 1",
                ).use { stmt ->
                    stmt.bindLong(1, sync.wipeBefore)
                    stmt.step()
                }
                writeMeta(conn, META_WIPE_BEFORE, sync.wipeBefore.toString())
            }

            // 1b. Enforce wipe_conversations_before floor
            val localWipeConvBefore = readMetaLong(conn, META_WIPE_CONVERSATIONS_BEFORE, 0L)
            val effectiveWipeConvBefore = maxOf(localWipeConvBefore, sync.wipeConversationsBefore)
            if (sync.wipeConversationsBefore > localWipeConvBefore) {
                conn.prepare(
                    "DELETE FROM utterances WHERE COALESCE(origin_at, at) <= ?",
                ).use { stmt ->
                    stmt.bindLong(1, sync.wipeConversationsBefore)
                    stmt.step()
                }
                conn.prepare(
                    "DELETE FROM conversations WHERE updated_at <= ?",
                ).use { stmt ->
                    stmt.bindLong(1, sync.wipeConversationsBefore)
                    stmt.step()
                }
                writeMeta(conn, META_WIPE_CONVERSATIONS_BEFORE, sync.wipeConversationsBefore.toString())
            }

            // 2. Apply companion tombstone key, deletedMemoryIds, and memory tombstones
            val incomingTombstoneKey = sync.tombstoneKey?.takeIf { it.isNotBlank() }
            if (incomingTombstoneKey != null) {
                writeMeta(conn, META_TOMBSTONE_KEY, incomingTombstoneKey)
            }
            val activeTombstoneKey = incomingTombstoneKey ?: readMetaString(conn, META_TOMBSTONE_KEY)?.takeIf { it.isNotBlank() }

            if (sync.deletedMemoryIds.isNotEmpty()) {
                val delAt = System.currentTimeMillis()
                for (delId in sync.deletedMemoryIds) {
                    softDeleteMemory(conn, delId, delAt)
                }
            }

            for (fp in sync.memoryTombstones) {
                conn.prepare(
                    "INSERT INTO memory_tombstones (fingerprint, scope, created_at, reason) VALUES (?, '', 0, 'sync') ON CONFLICT(fingerprint) DO NOTHING",
                ).use { stmt ->
                    stmt.bindText(1, fp)
                    stmt.step()
                }
            }
            if (sync.memoryTombstones.isNotEmpty()) {
                val allExisting = ArrayList<MemoryItem>()
                conn.prepare(
                    "SELECT id, assistant_id, kind, scope_kind, scope_key, status, slot, pinned, text, basis, confidence, observed_at, valid_from, valid_to, due_at, commitment, revalidate_after_ms, last_confirmed_at, superseded_by, rev, identifiers, digest, created_at, updated_at FROM memory_items WHERE status != 'deleted'",
                ).use { stmt ->
                    while (stmt.step()) allExisting += readMemoryItem(stmt)
                }
                val tombSet = sync.memoryTombstones.toSet()
                for (existing in allExisting) {
                    val scopeStr = existing.scope.keyString()
                    val unsaltedFp = TextToolkit.fingerprint(existing.text, scopeStr)
                    val keyedFp = activeTombstoneKey?.let { TextToolkit.fingerprint(existing.text, scopeStr, it) }
                    if (unsaltedFp in tombSet || (keyedFp != null && keyedFp in tombSet)) {
                        softDeleteMemory(conn, existing.id, existing.updatedAt)
                    }
                }
            }

            // 3. Profile & goals (goals is always a full server snapshot)
            sync.profile?.let { p ->
                val normalized = ProfileDefaults.normalizeProfile(p)
                upsertProfile(conn, normalized)
            }
            conn.execSQL("DELETE FROM assistant_goals")
            for (g in sync.goals) {
                conn.prepare(
                    "INSERT INTO assistant_goals (id, text, priority, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                ).use { stmt ->
                    stmt.bindText(1, g.id)
                    stmt.bindText(2, g.text)
                    stmt.bindLong(3, g.priority.toLong())
                    stmt.bindText(4, g.status)
                    stmt.bindLong(5, g.createdAt)
                    stmt.bindLong(6, g.updatedAt)
                    stmt.step()
                }
            }

            // 4. User model blocks (userModelBlocks is always a full server snapshot)
            conn.execSQL("DELETE FROM user_model_blocks")
            for (b in sync.userModelBlocks) {
                if (b.updatedAt <= effectiveWipeBefore && b.updatedAt > 0L) continue
                conn.prepare(
                    """
                    INSERT INTO user_model_blocks (block_key, title, content, pinned, confidence, observation_count, session_count, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(block_key) DO UPDATE SET
                        title = excluded.title,
                        content = excluded.content,
                        pinned = excluded.pinned,
                        confidence = excluded.confidence,
                        observation_count = excluded.observation_count,
                        session_count = excluded.session_count,
                        updated_at = excluded.updated_at
                    """.trimIndent(),
                ).use { stmt ->
                    stmt.bindText(1, b.blockKey)
                    stmt.bindText(2, b.title)
                    stmt.bindText(3, b.content)
                    stmt.bindLong(4, if (b.pinned) 1L else 0L)
                    stmt.bindDouble(5, b.confidence)
                    stmt.bindLong(6, b.observationCount.toLong())
                    stmt.bindLong(7, b.sessionCount.toLong())
                    stmt.bindLong(8, b.updatedAt)
                    stmt.step()
                }
            }

            // 5. Memory items (anti-resurrection + soft-delete cascade)
            val deletedIdSet = sync.deletedMemoryIds.toSet()
            for (delta in sync.memoryItems) {
                val item = delta.toMemoryItem()
                if (item.status == MemoryStatus.deleted || item.id in deletedIdSet) {
                    softDeleteMemory(conn, item.id, item.updatedAt)
                    continue
                }
                if (item.observedAt <= effectiveWipeBefore) continue
                if (SecretFilter.looksSecret(item.text) != null) continue
                if (isItemTombstoned(conn, item.text, item.scope.keyString(), activeTombstoneKey)) continue
                writeMemoryItem(conn, item)
            }

            // 6. Conversations
            val deletedConversationIds = HashSet<String>()
            for (c in sync.conversations) {
                if (c.deleted) {
                    deletedConversationIds += c.id
                    conn.prepare("DELETE FROM utterances WHERE conversation_id = ?").use { stmt ->
                        stmt.bindText(1, c.id)
                        stmt.step()
                    }
                    conn.prepare("DELETE FROM conversations WHERE id = ?").use { stmt ->
                        stmt.bindText(1, c.id)
                        stmt.step()
                    }
                } else if (c.updatedAt == 0L || c.updatedAt > effectiveWipeConvBefore) {
                    upsertConversation(conn, c)
                }
            }

            // 7. Utterances
            for (u in sync.utterances) {
                if (u.deletedAt != null) {
                    if (u.clientTurnId != null && u.deviceId != null) {
                        conn.prepare("DELETE FROM utterances WHERE device_id = ? AND client_turn_id = ?").use { stmt ->
                            stmt.bindText(1, u.deviceId)
                            stmt.bindText(2, u.clientTurnId)
                            stmt.step()
                        }
                    } else if (u.id > 0L) {
                        conn.prepare("DELETE FROM utterances WHERE remote_id = ?").use { stmt ->
                            stmt.bindLong(1, u.id)
                            stmt.step()
                        }
                    }
                    continue
                }
                if (u.conversationId in deletedConversationIds) continue
                if (effectiveWipeConvBefore > 0L && (u.originAt ?: u.at) <= effectiveWipeConvBefore) continue

                // Ensure parent conversation exists even if delta arrived out of order
                upsertConversation(
                    conn,
                    ConversationMeta(
                        id = u.conversationId,
                        startedAt = u.at,
                        updatedAt = u.at,
                    ),
                )

                if (u.clientTurnId != null && u.deviceId != null) {
                    var updatedExisting = false
                    conn.prepare(
                        """
                        UPDATE utterances
                        SET remote_id = ?, turn = ?, source = ?, text = ?, heard = ?, interrupted = ?,
                            at = ?, server_seq = ?, origin_at = COALESCE(?, origin_at), pending_sync = 0, deleted_at = NULL
                        WHERE device_id = ? AND client_turn_id = ? AND role = ?
                        """.trimIndent(),
                    ).use { stmt ->
                        stmt.bindLong(1, u.id)
                        stmt.bindLong(2, u.turn.toLong())
                        stmt.bindText(3, u.source)
                        stmt.bindText(4, u.text)
                        stmt.bindTextOrNull(5, u.heard)
                        stmt.bindLong(6, u.interrupted.toLong())
                        stmt.bindLong(7, u.at)
                        stmt.bindLong(8, u.serverSeq)
                        stmt.bindLongOrNull(9, u.originAt)
                        stmt.bindText(10, u.deviceId)
                        stmt.bindText(11, u.clientTurnId)
                        stmt.bindText(12, u.role)
                        stmt.step()
                    }
                    conn.prepare(
                        "SELECT 1 FROM utterances WHERE device_id = ? AND client_turn_id = ? AND role = ?",
                    ).use { stmt ->
                        stmt.bindText(1, u.deviceId)
                        stmt.bindText(2, u.clientTurnId)
                        stmt.bindText(3, u.role)
                        updatedExisting = stmt.step()
                    }
                    if (updatedExisting) continue
                }

                conn.prepare(
                    """
                    INSERT INTO utterances (
                        remote_id, conversation_id, turn, role, source, text, heard, interrupted, at,
                        client_turn_id, device_id, parent_server_seq, server_seq, origin_at, pending_sync, deleted_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, NULL)
                    ON CONFLICT(remote_id) WHERE remote_id IS NOT NULL DO UPDATE SET
                        conversation_id = excluded.conversation_id,
                        turn = excluded.turn,
                        role = excluded.role,
                        source = excluded.source,
                        text = excluded.text,
                        heard = excluded.heard,
                        interrupted = excluded.interrupted,
                        at = excluded.at,
                        server_seq = excluded.server_seq,
                        pending_sync = 0,
                        deleted_at = NULL
                    """.trimIndent(),
                ).use { stmt ->
                    if (u.id > 0L) stmt.bindLong(1, u.id) else stmt.bindNull(1)
                    stmt.bindText(2, u.conversationId)
                    stmt.bindLong(3, u.turn.toLong())
                    stmt.bindText(4, u.role)
                    stmt.bindText(5, u.source)
                    stmt.bindText(6, u.text)
                    stmt.bindTextOrNull(7, u.heard)
                    stmt.bindLong(8, u.interrupted.toLong())
                    stmt.bindLong(9, u.at)
                    stmt.bindTextOrNull(10, u.clientTurnId)
                    stmt.bindTextOrNull(11, u.deviceId)
                    stmt.bindLong(12, u.serverSeq)
                    stmt.bindLongOrNull(13, u.originAt)
                    stmt.step()
                }
            }

            // 8. Deleted sessions first, then session summaries & events
            val deletedSessionSet = sync.deletedSessions.toSet()
            for (sid in sync.deletedSessions) {
                conn.prepare(
                    "INSERT INTO deleted_sessions (session_id, deleted_at) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET deleted_at = excluded.deleted_at",
                ).use { stmt ->
                    stmt.bindText(1, sid)
                    stmt.bindLong(2, System.currentTimeMillis())
                    stmt.step()
                }
                conn.prepare("DELETE FROM sessions WHERE id = ?").use { stmt ->
                    stmt.bindText(1, sid)
                    stmt.step()
                }
            }

            for (s in sync.sessions) {
                val sid = s.resolvedId()
                if (sid.isBlank() || sid in deletedSessionSet || isSessionDeleted(conn, sid)) continue
                conn.prepare(
                    """
                    INSERT INTO sessions (id, title, project, provider_id, status, created_at, updated_at, last_seq)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        title = excluded.title,
                        project = excluded.project,
                        provider_id = excluded.provider_id,
                        status = excluded.status,
                        updated_at = MAX(sessions.updated_at, excluded.updated_at),
                        last_seq = MAX(sessions.last_seq, excluded.last_seq)
                    """.trimIndent(),
                ).use { stmt ->
                    stmt.bindText(1, sid)
                    stmt.bindText(2, s.title)
                    stmt.bindTextOrNull(3, s.resolvedProject())
                    stmt.bindTextOrNull(4, s.providerId)
                    stmt.bindText(5, s.resolvedStatus())
                    stmt.bindLong(6, s.createdAt)
                    stmt.bindLong(7, s.resolvedUpdatedAt())
                    stmt.bindLong(8, s.lastSeq)
                    stmt.step()
                }
            }

            for (ev in sync.sessionEvents) {
                if (ev.sessionId in deletedSessionSet || isSessionDeleted(conn, ev.sessionId)) continue
                conn.prepare(
                    """
                    INSERT INTO sessions (id, title, status, created_at, updated_at, last_seq)
                    VALUES (?, '', 'idle', ?, ?, ?)
                    ON CONFLICT(id) DO NOTHING
                    """.trimIndent(),
                ).use { stmt ->
                    stmt.bindText(1, ev.sessionId)
                    stmt.bindLong(2, ev.at)
                    stmt.bindLong(3, ev.at)
                    stmt.bindLong(4, ev.seq)
                    stmt.step()
                }
                conn.prepare(
                    """
                    INSERT INTO session_events (session_id, seq, method, params, at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(session_id, seq) DO UPDATE SET
                        method = excluded.method,
                        params = excluded.params,
                        at = excluded.at
                    """.trimIndent(),
                ).use { stmt ->
                    stmt.bindText(1, ev.sessionId)
                    stmt.bindLong(2, ev.seq)
                    stmt.bindText(3, ev.method)
                    stmt.bindText(4, ev.resolvedParamsJson())
                    stmt.bindLong(5, ev.at)
                    stmt.step()
                }
            }

            // 9. Pending approvals snapshot
            conn.execSQL("DELETE FROM pending_approvals")
            for (ap in sync.allPendingApprovals()) {
                conn.prepare(
                    "INSERT INTO pending_approvals (id, json, created_at) VALUES (?, ?, ?)",
                ).use { stmt ->
                    stmt.bindText(1, ap.id)
                    stmt.bindText(2, CompanionJson.encodeToString(PendingApprovalItem.serializer(), ap))
                    stmt.bindLong(3, ap.createdAt)
                    stmt.step()
                }
            }

            // 10. Advance cursors monotonically
            val curSeq = readMetaLong(conn, META_SERVER_SEQ, 0L)
            if (sync.serverSeq > curSeq) {
                writeMeta(conn, META_SERVER_SEQ, sync.serverSeq.toString())
            }
            val curSess = readMetaLong(conn, META_SESSION_CURSOR, 0L)
            val maxEventRowid = sync.sessionEvents.mapNotNull { it.rowid }.maxOrNull() ?: 0L
            val nextSess = if (sync.nextSessionCursor != null || maxEventRowid > 0L) {
                maxOf(curSess, sync.nextSessionCursor ?: 0L, maxEventRowid)
            } else {
                val maxEventSeq = sync.sessionEvents.maxOfOrNull { it.seq } ?: 0L
                maxOf(curSess, sync.sessionCursor, maxEventSeq)
            }
            if (nextSess > curSess) {
                writeMeta(conn, META_SESSION_CURSOR, nextSess.toString())
            }
        }
    }

    fun listSessions(): List<SessionSummary> = db.read { conn ->
        val out = ArrayList<SessionSummary>()
        conn.prepare(
            "SELECT id, title, project, provider_id, status, created_at, updated_at, last_seq FROM sessions ORDER BY updated_at DESC",
        ).use { stmt ->
            while (stmt.step()) {
                out += SessionSummary(
                    id = stmt.getText(0),
                    title = stmt.getText(1),
                    project = stmt.getTextOrNull(2),
                    providerId = stmt.getTextOrNull(3),
                    status = stmt.getText(4),
                    createdAt = stmt.getLong(5),
                    updatedAt = stmt.getLong(6),
                    lastSeq = stmt.getLong(7),
                )
            }
        }
        out
    }

    fun listSessionEvents(sessionId: String): List<SessionEventDelta> = db.read { conn ->
        val out = ArrayList<SessionEventDelta>()
        conn.prepare(
            "SELECT session_id, seq, method, params, at FROM session_events WHERE session_id = ? ORDER BY seq ASC",
        ).use { stmt ->
            stmt.bindText(1, sessionId)
            while (stmt.step()) {
                out += SessionEventDelta(
                    sessionId = stmt.getText(0),
                    seq = stmt.getLong(1),
                    method = stmt.getText(2),
                    paramsJson = stmt.getText(3),
                    at = stmt.getLong(4),
                )
            }
        }
        out
    }

    fun listPendingApprovals(): List<PendingApprovalItem> = db.read { conn ->
        val out = ArrayList<PendingApprovalItem>()
        conn.prepare("SELECT json FROM pending_approvals ORDER BY created_at ASC").use { stmt ->
            while (stmt.step()) {
                try {
                    out += CompanionJson.decodeFromString(PendingApprovalItem.serializer(), stmt.getText(0))
                } catch (_: Throwable) {
                }
            }
        }
        out
    }

    fun replaceOrchestratorRuns(runs: List<OrchestratorRunSummary>) {
        db.transaction { conn ->
            conn.execSQL("DELETE FROM orchestrator_runs")
            for (run in runs.take(50)) {
                upsertOrchestratorRunInternal(conn, run)
            }
        }
    }

    fun upsertOrchestratorRun(run: OrchestratorRunSummary) {
        db.transaction { conn ->
            upsertOrchestratorRunInternal(conn, run)
        }
    }

    private fun upsertOrchestratorRunInternal(conn: SQLiteConnection, run: OrchestratorRunSummary) {
        val raw = CompanionJson.encodeToString(OrchestratorRunSummary.serializer(), run)
        conn.prepare(
            """
            INSERT INTO orchestrator_runs (run_id, session_id, status, json, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(run_id) DO UPDATE SET
                session_id = excluded.session_id,
                status = excluded.status,
                json = excluded.json,
                created_at = excluded.created_at
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindText(1, run.runId)
            stmt.bindText(2, run.sessionId)
            stmt.bindText(3, run.status)
            stmt.bindText(4, raw)
            stmt.bindText(5, run.createdAt)
            stmt.step()
        }
    }

    fun listOrchestratorRuns(limit: Int = 30): List<OrchestratorRunSummary> = db.read { conn ->
        val out = ArrayList<OrchestratorRunSummary>()
        conn.prepare(
            """
            SELECT json FROM orchestrator_runs
            ORDER BY CASE WHEN status IN ('running', 'queued') THEN 0 ELSE 1 END ASC, created_at DESC
            LIMIT ?
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindLong(1, limit.coerceIn(1, 50).toLong())
            while (stmt.step()) {
                try {
                    out += CompanionJson.decodeFromString(OrchestratorRunSummary.serializer(), stmt.getText(0))
                } catch (_: Throwable) {
                }
            }
        }
        out
    }

    fun clearAll() {
        db.transaction { conn ->
            conn.execSQL("DELETE FROM orchestrator_runs")
            conn.execSQL("DELETE FROM pending_approvals")
            conn.execSQL("DELETE FROM session_events")
            conn.execSQL("DELETE FROM sessions")
            conn.execSQL("DELETE FROM deleted_sessions")
            conn.execSQL("DELETE FROM utterances")
            conn.execSQL("DELETE FROM conversations")
            conn.execSQL("DELETE FROM user_model_blocks")
            conn.execSQL("DELETE FROM memory_tombstones")
            if (db.hasFts5) conn.execSQL("DELETE FROM memory_fts")
            conn.execSQL("DELETE FROM memory_items")
            conn.execSQL("DELETE FROM assistant_goals")
            conn.execSQL("DELETE FROM assistant_profile")
            conn.execSQL("DELETE FROM companion_meta")
        }
    }

    private fun writeMemoryItem(conn: SQLiteConnection, item: MemoryItem) {
        val idsJson = CompanionJson.encodeToString(ListSerializer(String.serializer()), item.identifiers)
        conn.prepare(
            """
            INSERT INTO memory_items (
                id, assistant_id, kind, scope_kind, scope_key, status, slot, pinned, text, basis, confidence,
                observed_at, valid_from, valid_to, due_at, commitment, revalidate_after_ms, last_confirmed_at,
                superseded_by, rev, identifiers, digest, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                scope_kind = excluded.scope_kind,
                scope_key = excluded.scope_key,
                status = excluded.status,
                slot = excluded.slot,
                pinned = excluded.pinned,
                text = excluded.text,
                basis = excluded.basis,
                confidence = excluded.confidence,
                observed_at = excluded.observed_at,
                valid_from = excluded.valid_from,
                valid_to = excluded.valid_to,
                due_at = excluded.due_at,
                commitment = excluded.commitment,
                revalidate_after_ms = excluded.revalidate_after_ms,
                last_confirmed_at = excluded.last_confirmed_at,
                superseded_by = excluded.superseded_by,
                rev = excluded.rev,
                identifiers = excluded.identifiers,
                digest = excluded.digest,
                updated_at = excluded.updated_at
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindText(1, item.id)
            stmt.bindText(2, item.assistantId)
            stmt.bindText(3, item.kind.name)
            stmt.bindText(4, item.scope.kind.name)
            stmt.bindText(5, item.scope.key)
            stmt.bindText(6, item.status.name)
            stmt.bindTextOrNull(7, item.slot)
            stmt.bindLong(8, if (item.pinned) 1L else 0L)
            stmt.bindText(9, item.text)
            stmt.bindText(10, item.basis.name)
            stmt.bindDouble(11, item.confidence)
            stmt.bindLong(12, item.observedAt)
            stmt.bindLongOrNull(13, item.validFrom)
            stmt.bindLongOrNull(14, item.validTo)
            stmt.bindLongOrNull(15, item.dueAt)
            stmt.bindTextOrNull(16, item.commitment)
            stmt.bindLongOrNull(17, item.revalidateAfterMs)
            stmt.bindLong(18, item.lastConfirmedAt)
            stmt.bindTextOrNull(19, item.supersededBy)
            stmt.bindLong(20, item.rev.toLong())
            stmt.bindText(21, idsJson)
            stmt.bindText(22, item.digest.ifBlank { TextToolkit.digest(item.text) })
            stmt.bindLong(23, item.createdAt)
            stmt.bindLong(24, item.updatedAt)
            stmt.step()
        }
        if (db.hasFts5) {
            conn.prepare("DELETE FROM memory_fts WHERE ref = ?").use { stmt ->
                stmt.bindText(1, item.id)
                stmt.step()
            }
            if (item.status != MemoryStatus.deleted) {
                val ftsText = item.slot?.let { "${item.text} ${it.replace(Regex("[._]+"), " ")}" } ?: item.text
                conn.prepare("INSERT INTO memory_fts (ref, text) VALUES (?, ?)").use { stmt ->
                    stmt.bindText(1, item.id)
                    stmt.bindText(2, ftsText)
                    stmt.step()
                }
            }
        }
    }

    private fun softDeleteMemory(conn: SQLiteConnection, itemId: String, updatedAt: Long) {
        if (db.hasFts5) {
            conn.prepare("DELETE FROM memory_fts WHERE ref = ?").use { stmt ->
                stmt.bindText(1, itemId)
                stmt.step()
            }
        }
        conn.prepare(
            """
            UPDATE memory_items
            SET status = 'deleted', text = '', identifiers = '[]', digest = '', slot = NULL, pinned = 0,
                valid_from = NULL, valid_to = NULL, due_at = NULL, commitment = NULL, superseded_by = NULL,
                revalidate_after_ms = NULL, rev = rev + 1, updated_at = ?
            WHERE id = ? AND status != 'deleted'
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindLong(1, updatedAt)
            stmt.bindText(2, itemId)
            stmt.step()
        }
    }

    private fun isItemTombstoned(
        conn: SQLiteConnection,
        text: String,
        scopeKey: String,
        tombstoneKey: String? = readMetaString(conn, META_TOMBSTONE_KEY)?.takeIf { it.isNotBlank() },
    ): Boolean {
        if (isTombstoned(conn, TextToolkit.fingerprint(text, scopeKey))) return true
        if (!tombstoneKey.isNullOrBlank() && isTombstoned(conn, TextToolkit.fingerprint(text, scopeKey, tombstoneKey))) {
            return true
        }
        return false
    }

    private fun isTombstoned(conn: SQLiteConnection, fingerprint: String): Boolean {
        conn.prepare("SELECT 1 FROM memory_tombstones WHERE fingerprint = ?").use { stmt ->
            stmt.bindText(1, fingerprint)
            return stmt.step()
        }
    }

    private fun isSessionDeleted(conn: SQLiteConnection, sessionId: String): Boolean {
        conn.prepare("SELECT 1 FROM deleted_sessions WHERE session_id = ?").use { stmt ->
            stmt.bindText(1, sessionId)
            return stmt.step()
        }
    }

    private fun upsertConversation(conn: SQLiteConnection, conv: ConversationMeta) {
        conn.prepare(
            """
            INSERT INTO conversations (id, title, project, muse_session, started_at, updated_at, turns)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
                project = COALESCE(excluded.project, conversations.project),
                muse_session = COALESCE(excluded.muse_session, conversations.muse_session),
                updated_at = MAX(conversations.updated_at, excluded.updated_at),
                turns = MAX(conversations.turns, excluded.turns)
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindText(1, conv.id)
            stmt.bindText(2, conv.title)
            stmt.bindTextOrNull(3, conv.project)
            stmt.bindTextOrNull(4, conv.museSession)
            stmt.bindLong(5, conv.startedAt)
            stmt.bindLong(6, conv.updatedAt)
            stmt.bindLong(7, conv.turns.toLong())
            stmt.step()
        }
    }

    private fun readConversationById(conn: SQLiteConnection, id: String): ConversationMeta? {
        conn.prepare(
            "SELECT id, title, project, muse_session, started_at, updated_at, turns FROM conversations WHERE id = ?",
        ).use { stmt ->
            stmt.bindText(1, id)
            if (stmt.step()) {
                return ConversationMeta(
                    id = stmt.getText(0),
                    title = stmt.getText(1),
                    project = stmt.getTextOrNull(2),
                    museSession = stmt.getTextOrNull(3),
                    startedAt = stmt.getLong(4),
                    updatedAt = stmt.getLong(5),
                    turns = stmt.getLong(6).toInt(),
                )
            }
        }
        return null
    }

    private fun nextTurnNumber(conn: SQLiteConnection, conversationId: String): Int {
        conn.prepare("SELECT COALESCE(MAX(turn), 0) FROM utterances WHERE conversation_id = ?").use { stmt ->
            stmt.bindText(1, conversationId)
            if (stmt.step()) {
                return stmt.getLong(0).toInt() + 1
            }
        }
        return 1
    }

    private fun insertLocalUtterance(
        conn: SQLiteConnection,
        conversationId: String,
        turn: Int,
        role: String,
        source: String,
        text: String,
        heard: String?,
        interrupted: Int,
        at: Long,
        clientTurnId: String,
        deviceId: String,
        parentServerSeq: Long,
        originAt: Long,
        pendingSync: Int,
    ) {
        conn.prepare(
            """
            INSERT INTO utterances (
                remote_id, conversation_id, turn, role, source, text, heard, interrupted, at,
                client_turn_id, device_id, parent_server_seq, server_seq, origin_at, pending_sync, deleted_at
            ) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
            ON CONFLICT(device_id, client_turn_id, role) WHERE client_turn_id IS NOT NULL DO UPDATE SET
                text = excluded.text,
                heard = excluded.heard,
                interrupted = excluded.interrupted,
                pending_sync = excluded.pending_sync
            """.trimIndent(),
        ).use { stmt ->
            stmt.bindText(1, conversationId)
            stmt.bindLong(2, turn.toLong())
            stmt.bindText(3, role)
            stmt.bindText(4, source)
            stmt.bindText(5, text)
            stmt.bindTextOrNull(6, heard)
            stmt.bindLong(7, interrupted.toLong())
            stmt.bindLong(8, at)
            stmt.bindText(9, clientTurnId)
            stmt.bindText(10, deviceId)
            stmt.bindLong(11, parentServerSeq)
            stmt.bindLong(12, originAt)
            stmt.bindLong(13, pendingSync.toLong())
            stmt.step()
        }
    }

    private fun readMemoryItemById(conn: SQLiteConnection, id: String): MemoryItem? {
        conn.prepare(
            "SELECT id, assistant_id, kind, scope_kind, scope_key, status, slot, pinned, text, basis, confidence, observed_at, valid_from, valid_to, due_at, commitment, revalidate_after_ms, last_confirmed_at, superseded_by, rev, identifiers, digest, created_at, updated_at FROM memory_items WHERE id = ?",
        ).use { stmt ->
            stmt.bindText(1, id)
            if (stmt.step()) return readMemoryItem(stmt)
        }
        return null
    }

    private fun readMemoryItem(stmt: SQLiteStatement): MemoryItem {
        val kindStr = stmt.getText(2)
        val scopeKindStr = stmt.getText(3)
        val statusStr = stmt.getText(5)
        val basisStr = stmt.getText(9)
        val idsRaw = stmt.getText(20)
        val ids = try {
            CompanionJson.decodeFromString(ListSerializer(String.serializer()), idsRaw)
        } catch (_: Throwable) {
            emptyList()
        }
        return MemoryItem(
            id = stmt.getText(0),
            assistantId = stmt.getText(1),
            kind = MemoryKind.entries.firstOrNull { it.name == kindStr } ?: MemoryKind.fact,
            scope = Scope(
                kind = ScopeKind.entries.firstOrNull { it.name == scopeKindStr } ?: ScopeKind.global,
                key = stmt.getText(4),
            ),
            status = MemoryStatus.entries.firstOrNull { it.name == statusStr } ?: MemoryStatus.active,
            slot = stmt.getTextOrNull(6),
            pinned = stmt.getLong(7) != 0L,
            text = stmt.getText(8),
            basis = Basis.entries.firstOrNull { it.name == basisStr } ?: Basis.explicit,
            confidence = stmt.getDouble(10),
            observedAt = stmt.getLong(11),
            validFrom = stmt.getLongOrNull(12),
            validTo = stmt.getLongOrNull(13),
            dueAt = stmt.getLongOrNull(14),
            commitment = stmt.getTextOrNull(15),
            revalidateAfterMs = stmt.getLongOrNull(16),
            lastConfirmedAt = stmt.getLong(17),
            supersededBy = stmt.getTextOrNull(18),
            rev = stmt.getLong(19).toInt(),
            identifiers = ids,
            digest = stmt.getText(21),
            createdAt = stmt.getLong(22),
            updatedAt = stmt.getLong(23),
        )
    }

    private fun MemoryItemDelta.toMemoryItem(): MemoryItem {
        val resolvedScope = scope ?: Scope(
            kind = ScopeKind.entries.firstOrNull { it.name == scopeKind } ?: ScopeKind.global,
            key = scopeKey,
        )
        return MemoryItem(
            id = id,
            assistantId = assistantId,
            kind = MemoryKind.entries.firstOrNull { it.name == kind } ?: MemoryKind.fact,
            scope = resolvedScope,
            status = MemoryStatus.entries.firstOrNull { it.name == status } ?: MemoryStatus.active,
            slot = slot,
            pinned = pinned,
            text = text,
            basis = Basis.entries.firstOrNull { it.name == basis } ?: Basis.explicit,
            confidence = confidence,
            observedAt = observedAt,
            validFrom = validFrom,
            validTo = validTo,
            dueAt = dueAt,
            commitment = commitment,
            revalidateAfterMs = revalidateAfterMs,
            lastConfirmedAt = if (lastConfirmedAt > 0L) lastConfirmedAt else observedAt,
            supersededBy = supersededBy,
            rev = rev,
            identifiers = identifiers,
            digest = digest,
            createdAt = if (createdAt > 0L) createdAt else observedAt,
            updatedAt = if (updatedAt > 0L) updatedAt else observedAt,
        )
    }

    private fun buildFtsQuery(rawQuery: String): String? {
        val terms = TextToolkit.fold(rawQuery)
            .split(Regex("""[^a-z0-9]+"""))
            .filter { it.length >= 2 && it !in TextToolkit.STOPWORDS }
            .distinct()
            .take(10)
        if (terms.isEmpty()) return null
        return terms.joinToString(" OR ") { term ->
            if (term.length >= 3) "\"$term\"*" else "\"$term\""
        }
    }

    private fun SQLiteStatement.bindTextOrNull(index: Int, value: String?) {
        if (value == null) bindNull(index) else bindText(index, value)
    }

    private fun SQLiteStatement.bindLongOrNull(index: Int, value: Long?) {
        if (value == null) bindNull(index) else bindLong(index, value)
    }

    private fun SQLiteStatement.getTextOrNull(index: Int): String? {
        return if (isNull(index)) null else getText(index)
    }

    private fun SQLiteStatement.getLongOrNull(index: Int): Long? {
        return if (isNull(index)) null else getLong(index)
    }

    companion object {
        private const val META_SERVER_SEQ = "server_seq"
        private const val META_SESSION_CURSOR = "session_cursor"
        private const val META_WIPE_BEFORE = "wipe_before"
        private const val META_WIPE_CONVERSATIONS_BEFORE = "wipe_conversations_before"
        private const val META_TOMBSTONE_KEY = "tombstone_key"
        private const val META_AUTO_RECONNECT = "auto_reconnect_enabled"
    }
}
