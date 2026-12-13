package com.ancilla.companion.core.data

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.execSQL
import java.io.Closeable

class ContinuityDatabase(
    private val path: String,
    private val driver: BundledSQLiteDriver = BundledSQLiteDriver(),
) : Closeable {

    private val lock = Any()
    private val connection: SQLiteConnection = driver.open(path)
    @Volatile
    private var closed = false
    val hasFts5: Boolean

    init {
        synchronized(lock) {
            connection.execSQL("PRAGMA foreign_keys = ON")
            if (path != ":memory:") {
                connection.execSQL("PRAGMA journal_mode = WAL")
            }
            connection.execSQL("PRAGMA synchronous = NORMAL")
            createSchema(connection)
            hasFts5 = initFts5(connection)
        }
    }

    fun <T> read(block: (SQLiteConnection) -> T): T = synchronized(lock) {
        check(!closed) { "ContinuityDatabase is closed" }
        block(connection)
    }

    fun <T> transaction(block: (SQLiteConnection) -> T): T = synchronized(lock) {
        check(!closed) { "ContinuityDatabase is closed" }
        connection.execSQL("BEGIN IMMEDIATE")
        try {
            val result = block(connection)
            connection.execSQL("COMMIT")
            return result
        } catch (t: Throwable) {
            try {
                connection.execSQL("ROLLBACK")
            } catch (_: Throwable) {
            }
            throw t
        }
    }

    override fun close() {
        synchronized(lock) {
            if (closed) return
            closed = true
            connection.close()
        }
    }

    private fun createSchema(db: SQLiteConnection) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS companion_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS assistant_profile (
                id TEXT PRIMARY KEY,
                json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS assistant_goals (
                id TEXT PRIMARY KEY,
                text TEXT NOT NULL,
                priority INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'active',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS memory_items (
                id TEXT PRIMARY KEY,
                assistant_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                scope_kind TEXT NOT NULL,
                scope_key TEXT NOT NULL,
                status TEXT NOT NULL,
                slot TEXT,
                pinned INTEGER NOT NULL DEFAULT 0,
                text TEXT NOT NULL,
                basis TEXT NOT NULL,
                confidence REAL NOT NULL,
                observed_at INTEGER NOT NULL,
                valid_from INTEGER,
                valid_to INTEGER,
                due_at INTEGER,
                commitment TEXT,
                revalidate_after_ms INTEGER,
                last_confirmed_at INTEGER NOT NULL,
                superseded_by TEXT,
                rev INTEGER NOT NULL,
                identifiers TEXT NOT NULL,
                digest TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS memory_items_scope ON memory_items (assistant_id, status, scope_kind, scope_key)",
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS memory_items_digest ON memory_items (assistant_id, digest)",
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS memory_tombstones (
                fingerprint TEXT PRIMARY KEY,
                scope TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL DEFAULT 0,
                reason TEXT NOT NULL DEFAULT ''
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS user_model_blocks (
                block_key TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                content TEXT NOT NULL DEFAULT '',
                pinned INTEGER NOT NULL DEFAULT 0,
                confidence REAL NOT NULL DEFAULT 0.5,
                observation_count INTEGER NOT NULL DEFAULT 0,
                session_count INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                project TEXT,
                muse_session TEXT,
                started_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                turns INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent(),
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS conversations_updated ON conversations (updated_at DESC)",
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS utterances (
                local_id INTEGER PRIMARY KEY AUTOINCREMENT,
                remote_id INTEGER,
                conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
                turn INTEGER NOT NULL,
                role TEXT NOT NULL,
                source TEXT NOT NULL,
                text TEXT NOT NULL,
                heard TEXT,
                interrupted INTEGER NOT NULL DEFAULT 0,
                at INTEGER NOT NULL,
                client_turn_id TEXT,
                device_id TEXT,
                parent_server_seq INTEGER,
                server_seq INTEGER,
                origin_at INTEGER,
                pending_sync INTEGER NOT NULL DEFAULT 0,
                deleted_at INTEGER
            )
            """.trimIndent(),
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS utterances_conv ON utterances (conversation_id, server_seq, turn, local_id)",
        )
        db.execSQL(
            "CREATE UNIQUE INDEX IF NOT EXISTS utterances_remote_id ON utterances (remote_id) WHERE remote_id IS NOT NULL",
        )
        db.execSQL(
            "CREATE UNIQUE INDEX IF NOT EXISTS utterances_client_turn ON utterances (device_id, client_turn_id, role) WHERE client_turn_id IS NOT NULL",
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                project TEXT,
                provider_id TEXT,
                status TEXT NOT NULL DEFAULT 'idle',
                created_at INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS session_events (
                session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
                seq INTEGER NOT NULL,
                method TEXT NOT NULL,
                params TEXT NOT NULL DEFAULT '{}',
                at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (session_id, seq)
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS deleted_sessions (
                session_id TEXT PRIMARY KEY,
                deleted_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS pending_approvals (
                id TEXT PRIMARY KEY,
                json TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS orchestrator_runs (
                run_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                status TEXT NOT NULL,
                json TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS orchestrator_runs_created ON orchestrator_runs (created_at DESC)",
        )
    }

    private fun initFts5(db: SQLiteConnection): Boolean {
        return try {
            db.execSQL(
                "CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(ref UNINDEXED, text, prefix = '3 4', tokenize = 'unicode61 remove_diacritics 2')",
            )
            true
        } catch (_: Throwable) {
            false
        }
    }
}
