import type { DatabaseSync } from "node:sqlite";

/**
 * The assistant's database: its own file (`assistant.db` in the data folder), so that the feature can be taken out
 * by deleting one file, exported on its own, and never contends with the conversation store for a lock. The schema is
 * versioned with `PRAGMA user_version` and every step has an `up` and a `down`, so a release that adds a column can be
 * followed by one that removes it. A step runs in one transaction with its version bump: a crash leaves the old version.
 */

export interface Migration {
  version: number;
  name: string;
  up: string;
  /** Undoes `up`. Destructive by nature: the rollback guide says to export first. */
  down: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "memory and profile",
    up: `
CREATE TABLE assistant_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE assistant_profile (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE assistant_goals (
  id TEXT PRIMARY KEY, text TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE memory_items (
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
);
CREATE INDEX memory_items_scope ON memory_items (assistant_id, status, scope_kind, scope_key);
CREATE INDEX memory_items_slot ON memory_items (assistant_id, slot) WHERE slot IS NOT NULL;
CREATE INDEX memory_items_digest ON memory_items (assistant_id, digest);
CREATE INDEX memory_items_due ON memory_items (status, commitment, due_at);

CREATE TABLE memory_revisions (
  item_id TEXT NOT NULL REFERENCES memory_items (id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,
  text TEXT NOT NULL,
  basis TEXT NOT NULL,
  confidence REAL NOT NULL,
  observed_at INTEGER NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  due_at INTEGER,
  revalidate_after_ms INTEGER,
  source_ids TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, rev)
);

CREATE TABLE memory_sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  session_id TEXT,
  item_ref TEXT,
  turn_id TEXT,
  excerpt TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  trust TEXT NOT NULL,
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE memory_evidence (
  item_id TEXT NOT NULL REFERENCES memory_items (id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES memory_sources (id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,
  PRIMARY KEY (item_id, source_id)
);
CREATE INDEX memory_evidence_source ON memory_evidence (source_id);

CREATE TABLE memory_links (
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id, kind)
);
CREATE INDEX memory_links_to ON memory_links (to_id);

CREATE TABLE memory_tombstones (fingerprint TEXT PRIMARY KEY, scope TEXT NOT NULL, created_at INTEGER NOT NULL, reason TEXT NOT NULL);
CREATE TABLE capture_log (source_key TEXT PRIMARY KEY, processed_at INTEGER NOT NULL, outcome TEXT NOT NULL);

CREATE TABLE memory_summaries (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  period TEXT NOT NULL,
  text TEXT NOT NULL,
  derived_from TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE memory_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  item_id TEXT,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX memory_audit_item ON memory_audit (item_id);
`,
    down: `
DROP TABLE IF EXISTS memory_audit;
DROP TABLE IF EXISTS memory_summaries;
DROP TABLE IF EXISTS capture_log;
DROP TABLE IF EXISTS memory_tombstones;
DROP TABLE IF EXISTS memory_links;
DROP TABLE IF EXISTS memory_evidence;
DROP TABLE IF EXISTS memory_sources;
DROP TABLE IF EXISTS memory_revisions;
DROP TABLE IF EXISTS memory_items;
DROP TABLE IF EXISTS assistant_goals;
DROP TABLE IF EXISTS assistant_profile;
DROP TABLE IF EXISTS assistant_meta;
`,
  },
  {
    version: 2,
    name: "tasks and schedules",
    up: `
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  goal_id TEXT,
  status TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL,
  schedule_id TEXT,
  cwd TEXT NOT NULL,
  project TEXT NOT NULL,
  account TEXT,
  session_id TEXT,
  allow_writes INTEGER NOT NULL DEFAULT 0,
  max_turns INTEGER NOT NULL,
  max_minutes INTEGER NOT NULL,
  turns_used INTEGER NOT NULL DEFAULT 0,
  fence INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  finished_at INTEGER,
  result TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX tasks_status ON tasks (status, created_at);

CREATE TABLE task_steps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT,
  effect TEXT NOT NULL,
  verifier TEXT,
  status TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '',
  verified INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX task_steps_task ON task_steps (task_id, ord);

CREATE TABLE task_attempts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  step_id TEXT NOT NULL REFERENCES task_steps (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  fence INTEGER NOT NULL,
  command_id TEXT NOT NULL UNIQUE,
  session_id TEXT,
  turn_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX task_attempts_task ON task_attempts (task_id, number);
CREATE INDEX task_attempts_turn ON task_attempts (session_id, turn_id);

CREATE TABLE task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  attempt_id TEXT,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX task_events_task ON task_events (task_id, id);

CREATE TABLE task_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  state TEXT NOT NULL
);
CREATE INDEX task_checkpoints_task ON task_checkpoints (task_id, id);

CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  cwd TEXT NOT NULL,
  project TEXT NOT NULL,
  account TEXT,
  kind TEXT NOT NULL,
  every_minutes INTEGER,
  at_minute INTEGER,
  tz TEXT NOT NULL,
  start_at INTEGER,
  end_at INTEGER,
  max_runs INTEGER,
  runs INTEGER NOT NULL DEFAULT 0,
  catch_up TEXT NOT NULL,
  allow_writes INTEGER NOT NULL DEFAULT 0,
  steps TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX schedules_due ON schedules (enabled, next_run_at);
`,
    down: `
DROP TABLE IF EXISTS schedules;
DROP TABLE IF EXISTS task_checkpoints;
DROP TABLE IF EXISTS task_events;
DROP TABLE IF EXISTS task_attempts;
DROP TABLE IF EXISTS task_steps;
DROP TABLE IF EXISTS tasks;
`,
  },
  {
    version: 3,
    name: "conversations",
    // What was said in a call or typed to the assistant, so that the next call, and the text box, go on from it. Only words
    // are kept: no audio is ever stored.
    up: `
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  project TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX conversations_updated ON conversations (updated_at DESC);

CREATE TABLE utterances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  turn INTEGER NOT NULL,
  role TEXT NOT NULL,
  source TEXT NOT NULL,
  text TEXT NOT NULL,
  heard TEXT,
  interrupted INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
CREATE INDEX utterances_conversation ON utterances (conversation_id, id);
`,
    down: `
DROP TABLE IF EXISTS utterances;
DROP TABLE IF EXISTS conversations;
`,
  },
  {
    version: 4,
    name: "the Muse thread of a conversation",
    // When Muse is the call's model, the conversation goes on in one Muse thread, so that its history lives where Muse keeps it.
    up: `ALTER TABLE conversations ADD COLUMN muse_session TEXT;`,
    down: `ALTER TABLE conversations DROP COLUMN muse_session;`,
  },
  {
    version: 5,
    name: "notes by meaning",
    // The meaning of each note as a vector, from an embedding model the user named. Derived from the note and erased with it
    // (a vector can be turned back into much of the words that made it, so it is kept and removed exactly as the note is).
    up: `
CREATE TABLE memory_vectors (
  item_id TEXT PRIMARY KEY REFERENCES memory_items (id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL
);
CREATE INDEX memory_vectors_model ON memory_vectors (model);
`,
    down: `DROP TABLE IF EXISTS memory_vectors;`,
  },
  {
    version: 6,
    name: "saved avatars",
    // Avatars the user made or brought for the assistant: a figure of parts, pixel art, or a picture. The data is one JSON
    // document per avatar (checked on the way in, never larger than the limit in avatars.ts); the profile points at one by id.
    up: `
CREATE TABLE avatar_packs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX avatar_packs_updated ON avatar_packs (updated_at DESC);
`,
    down: `DROP TABLE IF EXISTS avatar_packs;`,
  },
  {
    version: 7,
    name: "resident sleep and cursors",
    up: `
CREATE INDEX memory_items_always ON memory_items (assistant_id, status, scope_kind, scope_key, updated_at DESC)
  WHERE pinned = 1 OR kind = 'constraint' OR kind = 'working' OR (kind = 'commitment' AND commitment = 'open');

CREATE TABLE ingest_cursors (
  stream TEXT PRIMARY KEY,
  last_rowid INTEGER NOT NULL DEFAULT 0,
  last_ts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE consolidation_queue (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  scheduled_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX consolidation_queue_due ON consolidation_queue (status, scheduled_at);
`,
    down: `
DROP INDEX IF EXISTS consolidation_queue_due;
DROP TABLE IF EXISTS consolidation_queue;
DROP TABLE IF EXISTS ingest_cursors;
DROP INDEX IF EXISTS memory_items_always;
`,
  },
  {
    version: 8,
    name: "cls bi-temporal graph and user model",
    up: `
ALTER TABLE memory_vectors ADD COLUMN vec_i8 BLOB;
ALTER TABLE memory_vectors ADD COLUMN scale REAL;

CREATE TABLE episodic_events (
  id TEXT PRIMARY KEY,
  stream TEXT NOT NULL,
  source_key TEXT NOT NULL UNIQUE,
  session_id TEXT,
  conversation_id TEXT REFERENCES conversations (id) ON DELETE SET NULL,
  utterance_id INTEGER REFERENCES utterances (id) ON DELETE SET NULL,
  source_id TEXT REFERENCES memory_sources (id) ON DELETE SET NULL,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  identifiers TEXT NOT NULL DEFAULT '[]',
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX episodic_events_scope ON episodic_events (scope_kind, scope_key, occurred_at DESC);
CREATE INDEX episodic_events_occurred ON episodic_events (occurred_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS episodic_fts USING fts5(ref UNINDEXED, summary, prefix = '3 4', tokenize = 'unicode61 remove_diacritics 2');

CREATE TABLE memory_nodes (
  id TEXT PRIMARY KEY,
  assistant_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  label TEXT NOT NULL,
  canonical TEXT NOT NULL,
  node_kind TEXT NOT NULL DEFAULT 'entity',
  merged_into TEXT REFERENCES memory_nodes (id) ON DELETE SET NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  UNIQUE (assistant_id, scope_kind, scope_key, canonical)
);
CREATE INDEX memory_nodes_scope ON memory_nodes (assistant_id, scope_kind, scope_key, canonical);

CREATE TABLE memory_mentions (
  node_id TEXT NOT NULL REFERENCES memory_nodes (id) ON DELETE CASCADE,
  item_id TEXT REFERENCES memory_items (id) ON DELETE CASCADE,
  event_id TEXT REFERENCES episodic_events (id) ON DELETE CASCADE,
  weight REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL
);
CREATE INDEX memory_mentions_node ON memory_mentions (node_id);
CREATE INDEX memory_mentions_item ON memory_mentions (item_id) WHERE item_id IS NOT NULL;
CREATE INDEX memory_mentions_event ON memory_mentions (event_id) WHERE event_id IS NOT NULL;

CREATE TABLE memory_edges (
  id TEXT PRIMARY KEY,
  assistant_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  src_node_id TEXT NOT NULL REFERENCES memory_nodes (id) ON DELETE CASCADE,
  dst_node_id TEXT NOT NULL REFERENCES memory_nodes (id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  superseded_by TEXT REFERENCES memory_edges (id) ON DELETE SET NULL,
  source_item_id TEXT REFERENCES memory_items (id) ON DELETE SET NULL,
  source_event_id TEXT REFERENCES episodic_events (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX memory_edges_src ON memory_edges (assistant_id, scope_kind, scope_key, src_node_id);
CREATE INDEX memory_edges_dst ON memory_edges (assistant_id, scope_kind, scope_key, dst_node_id);
CREATE INDEX memory_edges_item ON memory_edges (source_item_id) WHERE source_item_id IS NOT NULL;

CREATE TABLE mem_scenes (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX mem_scenes_scope ON mem_scenes (scope_kind, scope_key, ended_at DESC);

CREATE TABLE scene_members (
  scene_id TEXT NOT NULL REFERENCES mem_scenes (id) ON DELETE CASCADE,
  member_kind TEXT NOT NULL,
  member_id TEXT NOT NULL,
  PRIMARY KEY (scene_id, member_kind, member_id)
);
CREATE INDEX scene_members_target ON scene_members (member_kind, member_id);

CREATE TABLE derived_artifacts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX derived_artifacts_target ON derived_artifacts (kind, target_id);

CREATE TABLE artifact_lineage (
  artifact_id TEXT NOT NULL REFERENCES derived_artifacts (id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  PRIMARY KEY (artifact_id, source_kind, source_id)
);
CREATE INDEX artifact_lineage_source ON artifact_lineage (source_kind, source_id);

CREATE TABLE user_model_blocks (
  block_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0.5,
  observation_count INTEGER NOT NULL DEFAULT 0,
  session_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE user_model_observations (
  id TEXT PRIMARY KEY,
  block_key TEXT NOT NULL REFERENCES user_model_blocks (block_key) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  claim_text TEXT NOT NULL,
  polarity INTEGER NOT NULL DEFAULT 1,
  source_item_id TEXT REFERENCES memory_items (id) ON DELETE CASCADE,
  source_event_id TEXT REFERENCES episodic_events (id) ON DELETE CASCADE,
  observed_at INTEGER NOT NULL
);
CREATE INDEX user_model_obs_block ON user_model_observations (block_key, claim_key);
CREATE INDEX user_model_obs_item ON user_model_observations (source_item_id) WHERE source_item_id IS NOT NULL;

CREATE TABLE working_packets (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  packet_json TEXT NOT NULL,
  source_item_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX working_packets_session ON working_packets (session_id, created_at DESC);
`,
    down: `
DROP TABLE IF EXISTS episodic_fts;
DROP INDEX IF EXISTS working_packets_session;
DROP TABLE IF EXISTS working_packets;
DROP INDEX IF EXISTS user_model_obs_item;
DROP INDEX IF EXISTS user_model_obs_block;
DROP TABLE IF EXISTS user_model_observations;
DROP TABLE IF EXISTS user_model_blocks;
DROP INDEX IF EXISTS artifact_lineage_source;
DROP TABLE IF EXISTS artifact_lineage;
DROP INDEX IF EXISTS derived_artifacts_target;
DROP TABLE IF EXISTS derived_artifacts;
DROP INDEX IF EXISTS scene_members_target;
DROP TABLE IF EXISTS scene_members;
DROP INDEX IF EXISTS mem_scenes_scope;
DROP TABLE IF EXISTS mem_scenes;
DROP INDEX IF EXISTS memory_mentions_event;
DROP INDEX IF EXISTS memory_mentions_item;
DROP INDEX IF EXISTS memory_mentions_node;
DROP TABLE IF EXISTS memory_mentions;
DROP INDEX IF EXISTS memory_edges_item;
DROP INDEX IF EXISTS memory_edges_dst;
DROP INDEX IF EXISTS memory_edges_src;
DROP TABLE IF EXISTS memory_edges;
DROP INDEX IF EXISTS memory_nodes_scope;
DROP TABLE IF EXISTS memory_nodes;
DROP INDEX IF EXISTS episodic_events_occurred;
DROP INDEX IF EXISTS episodic_events_scope;
DROP TABLE IF EXISTS episodic_events;
ALTER TABLE memory_vectors DROP COLUMN scale;
ALTER TABLE memory_vectors DROP COLUMN vec_i8;
`,
  },
  {
    version: 9,
    name: "camel dag executive stigmergy and skills",
    up: `
ALTER TABLE task_steps ADD COLUMN step_kind TEXT NOT NULL DEFAULT 'provider_turn';
ALTER TABLE task_steps ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_steps ADD COLUMN capability_spec TEXT;
ALTER TABLE task_steps ADD COLUMN output_schema TEXT;
ALTER TABLE task_steps ADD COLUMN output_json TEXT;
ALTER TABLE task_steps ADD COLUMN taint_tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_steps ADD COLUMN fallback_on_fail TEXT;
ALTER TABLE task_steps ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 2;
CREATE INDEX task_steps_retry ON task_steps (task_id, status, step_kind);

CREATE TABLE procedural_skills (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  name TEXT NOT NULL,
  trigger_pattern TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  verifier TEXT,
  source_task_id TEXT REFERENCES tasks (id) ON DELETE SET NULL,
  superseded_by TEXT REFERENCES procedural_skills (id) ON DELETE SET NULL,
  verified_runs INTEGER NOT NULL DEFAULT 0,
  failed_runs INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  source_item_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX procedural_skills_scope ON procedural_skills (scope_kind, scope_key, status);

CREATE TABLE pro_events (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'upcoming',
  due_at INTEGER,
  utility REAL NOT NULL DEFAULT 0.5,
  source_item_id TEXT REFERENCES memory_items (id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks (id) ON DELETE SET NULL,
  schedule_id TEXT REFERENCES schedules (id) ON DELETE SET NULL,
  supersedes_id TEXT REFERENCES pro_events (id) ON DELETE SET NULL,
  surfaced_at INTEGER,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX pro_events_status ON pro_events (status, due_at);
CREATE INDEX pro_events_scope ON pro_events (scope_kind, scope_key, status);

CREATE TABLE pulse_briefings (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'pulse',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  coi_at_creation REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unread',
  pro_event_id TEXT REFERENCES pro_events (id) ON DELETE CASCADE,
  scene_id TEXT REFERENCES mem_scenes (id) ON DELETE SET NULL,
  source_item_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX pulse_briefings_unread ON pulse_briefings (status, created_at DESC);
`,
    down: `
DROP INDEX IF EXISTS pulse_briefings_unread;
DROP TABLE IF EXISTS pulse_briefings;
DROP INDEX IF EXISTS pro_events_scope;
DROP INDEX IF EXISTS pro_events_status;
DROP TABLE IF EXISTS pro_events;
DROP INDEX IF EXISTS procedural_skills_scope;
DROP TABLE IF EXISTS procedural_skills;
DROP INDEX IF EXISTS task_steps_retry;
ALTER TABLE task_steps DROP COLUMN max_retries;
ALTER TABLE task_steps DROP COLUMN fallback_on_fail;
ALTER TABLE task_steps DROP COLUMN taint_tags;
ALTER TABLE task_steps DROP COLUMN output_json;
ALTER TABLE task_steps DROP COLUMN output_schema;
ALTER TABLE task_steps DROP COLUMN capability_spec;
ALTER TABLE task_steps DROP COLUMN depends_on;
ALTER TABLE task_steps DROP COLUMN step_kind;
`,
  },
  {
    version: 10,
    name: "companion devices and bidirectional sync",
    up: `
CREATE TABLE paired_devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  public_key TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER,
  sync_cursor INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX paired_devices_active ON paired_devices (revoked_at, last_seen_at DESC);

CREATE TABLE utterance_sync (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  utterance_id INTEGER UNIQUE REFERENCES utterances (id) ON DELETE SET NULL,
  original_utterance_id INTEGER NOT NULL,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  client_turn_id TEXT,
  device_id TEXT REFERENCES paired_devices (device_id) ON DELETE SET NULL,
  server_seq INTEGER NOT NULL UNIQUE,
  origin_at INTEGER,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX utterance_sync_client_dedup
  ON utterance_sync (device_id, client_turn_id, role)
  WHERE client_turn_id IS NOT NULL AND device_id IS NOT NULL;
CREATE INDEX utterance_sync_seq ON utterance_sync (server_seq ASC);
CREATE INDEX utterance_sync_conv ON utterance_sync (conversation_id, server_seq ASC);

CREATE TABLE companion_sync_log (
  server_seq INTEGER PRIMARY KEY,
  entity_kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX companion_sync_log_entity ON companion_sync_log (entity_kind, entity_id, server_seq DESC);

INSERT INTO utterance_sync (
  utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at
)
SELECT id, id, conversation_id, role, NULL, NULL, id, at, NULL
FROM utterances
ORDER BY id ASC;

INSERT INTO assistant_meta (key, value)
VALUES ('companion_seq', CAST(COALESCE((SELECT MAX(server_seq) FROM utterance_sync), 0) AS TEXT))
ON CONFLICT(key) DO UPDATE SET
  value = CAST(MAX(CAST(assistant_meta.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT);
`,
    down: `
DROP INDEX IF EXISTS companion_sync_log_entity;
DROP TABLE IF EXISTS companion_sync_log;
DROP INDEX IF EXISTS utterance_sync_conv;
DROP INDEX IF EXISTS utterance_sync_seq;
DROP INDEX IF EXISTS utterance_sync_client_dedup;
DROP TABLE IF EXISTS utterance_sync;
DROP INDEX IF EXISTS paired_devices_active;
DROP TABLE IF EXISTS paired_devices;
DELETE FROM assistant_meta WHERE key IN ('companion_seq', 'companion_tombstone_key');
`,
  },
  {
    version: 11,
    name: "voice task assignments",
    up: `
ALTER TABLE tasks ADD COLUMN voice_request_key TEXT;
CREATE UNIQUE INDEX tasks_voice_request_key ON tasks(voice_request_key) WHERE voice_request_key IS NOT NULL;
ALTER TABLE task_steps ADD COLUMN worker_target TEXT;
ALTER TABLE task_steps ADD COLUMN worker_session_id TEXT;
`,
    down: `
ALTER TABLE task_steps DROP COLUMN worker_session_id;
ALTER TABLE task_steps DROP COLUMN worker_target;
DROP INDEX tasks_voice_request_key;
ALTER TABLE tasks DROP COLUMN voice_request_key;
`,
  },
  {
    version: 12,
    name: "orchestrator verified skill provenance",
    up: `
ALTER TABLE procedural_skills ADD COLUMN source_run_id TEXT;
ALTER TABLE procedural_skills ADD COLUMN harbor_digest TEXT;
ALTER TABLE procedural_skills ADD COLUMN isolation_tier TEXT;
CREATE INDEX procedural_skills_harbor ON procedural_skills (scope_kind, scope_key, harbor_digest)
  WHERE harbor_digest IS NOT NULL;
`,
    down: `
DROP INDEX IF EXISTS procedural_skills_harbor;
ALTER TABLE procedural_skills DROP COLUMN isolation_tier;
ALTER TABLE procedural_skills DROP COLUMN harbor_digest;
ALTER TABLE procedural_skills DROP COLUMN source_run_id;
`,
  },
];

/** The full text index. Kept apart from the migrations because it is built by hand, and rebuilt when it cannot be trusted. */
export const FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(ref UNINDEXED, text, prefix = '3 4', tokenize = 'unicode61 remove_diacritics 2')`;
export const EPISODIC_FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS episodic_fts USING fts5(ref UNINDEXED, summary, prefix = '3 4', tokenize = 'unicode61 remove_diacritics 2')`;

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

/** Runs `fn` in a write transaction. */
function atomically<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* SQLite already ended it */
    }
    throw error;
  }
}

/** Brings the database to `target` (the latest by default), one step at a time. A database newer than this program is refused, never altered. */
export function migrate(db: DatabaseSync, target: number = LATEST_VERSION): number {
  const current = schemaVersion(db);
  if (current > LATEST_VERSION) throw new Error(`The assistant database is version ${current}, newer than this Ancilla understands (${LATEST_VERSION}). Update Ancilla, or restore an older assistant.db.`);
  for (const step of MIGRATIONS) {
    if (step.version <= current || step.version > target) continue;
    atomically(db, () => {
      db.exec(step.up);
      db.exec(`PRAGMA user_version = ${step.version}`);
    });
  }
  return schemaVersion(db);
}

/** Undoes steps down to `target`, newest first. The data in the dropped tables is gone: export first. */
export function rollbackTo(db: DatabaseSync, target: number): number {
  for (const step of [...MIGRATIONS].reverse()) {
    if (step.version > schemaVersion(db) || step.version <= target) continue;
    atomically(db, () => {
      if (step.version === 1) db.exec("DROP TABLE IF EXISTS memory_fts");
      if (step.version === 8) db.exec("DROP TABLE IF EXISTS episodic_fts");
      db.exec(step.down);
      db.exec(`PRAGMA user_version = ${step.version - 1}`);
    });
  }
  return schemaVersion(db);
}
