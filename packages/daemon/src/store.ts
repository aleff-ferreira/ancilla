import { DatabaseSync } from "node:sqlite";
import { parseSubscriptionUsage, type SubscriptionUsage } from "./sessions.js";
import {
  normalizeProviderId,
  type ProviderId,
  type SessionJournal,
  type StoredJournalEvent,
} from "./providers/types.js";
import { DEFAULT_RESEARCH_SETTINGS, resolveResearchConfig, type ResearchConfig, type ResearchSettings } from "./research/config.js";
import type { ResearchEvent, ResearchRunState, ResearchStatus, WorkerStatus } from "./research/types.js";
import type {
  AdaptiveHedgeControllerState,
  OrchestratorConfig,
  OrchestratorRunRecord,
  OrchestratorRunStatus,
  OrchestratorRunView,
  OrchestratorTeamBlueprint,
} from "./orchestrator/types.js";
import type {
  HarborStage,
  HarborStatus,
  OrchestratorCalibrationRecord,
  OrchestratorCalibrationUpdate,
  OrchestratorEventRecord,
  OrchestratorHarborRunRecord,
  OrchestratorTxnLeaseRecord,
  WorkspaceTxnMode,
} from "./orchestrator/txnTypes.js";
import type { ProviderIsolationTier } from "./providers/types.js";
import { createInitialHedgeState, parseHedgeControllerState } from "./orchestrator/resilience.js";

export type ApiProviderKind = "openai" | "anthropic" | "google";

export interface ProviderAccountRecord {
  id: string;
  providerId: ProviderId;
  name: string;
  runtimeOverride: string | null;
  binaryPath: string | null;
  customArgs: string[];
  apiKind: ApiProviderKind | null;
  apiBaseUrl: string | null;
  secretKeyId: string | null;
  stripAmbientKeys: boolean;
  defaultModelId: string | null;
  customModels: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

export interface UpsertProviderAccountInput {
  id: string;
  providerId: ProviderId;
  name: string;
  runtimeOverride?: string | null;
  binaryPath?: string | null;
  customArgs?: string[];
  apiKind?: ApiProviderKind | null;
  apiBaseUrl?: string | null;
  secretKeyId?: string | null;
  stripAmbientKeys?: boolean;
  defaultModelId?: string | null;
  customModels?: string[];
  createdAt?: string;
  lastUsedAt?: string | null;
}

export interface Project {
  id: number;
  cwd: string;
  displayName: string;
  customName?: boolean;
  pinned: boolean;
  hidden: boolean;
  createdAt: string;
  updatedAt: string;
  /** Latest activity across the project's visible sessions, or its creation time. */
  activityAt: string;
  /** Which agent provider new threads in this project default to (`muse` when unset). */
  defaultProviderId: ProviderId;
  /** The profile new threads in this project default to; null for the default login. */
  defaultAccountId: string | null;
  inheritsThreadProvider: boolean;
  /** Every folder the project groups: its own cwd first, then the folders added to it. */
  folders: ProjectFolder[];
}

export interface ProjectFolder {
  cwd: string;
  displayName: string;
  customName?: boolean;
}

/** Error thrown when an invalid project folder hierarchy or grouping is requested. */
export class ProjectFolderError extends Error {}

/** Provenance level for session titles; higher precedence sources protect against lower-ranked overrides. */
export type TitleSource = "placeholder" | "auto" | "user";

const TITLE_RANK: Record<TitleSource, number> = { placeholder: 0, auto: 1, user: 2 };

export interface SessionRecord {
  id: string;
  projectId: number;
  /** Private execution directory for a conversation without a project. */
  generalWorkspace?: string;
  title: string;
  titleSource: TitleSource;
  status: string;
  turnCount: number;
  /** The model Muse last reported for the session. */
  modelId: string | null;
  /**
   * The model the user picked for this thread, here or in Muse; null when nobody has. Discovery and resume
   * never touch it, so a host that comes back reporting another model can be set right again.
   */
  chosenModelId: string | null;
  /**
   * Who made the session: `ancilla` for threads started here, `muse` for ones discovered on a host, and
   * `research-worker` for the archived sessions a DeepResearch run starts to do its searching.
   */
  origin: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  activityAt: string;
  /** `settled` shelves the thread; `active` keeps it out of auto-settle until its next activity. */
  settledOverride: SettledOverride | null;
  settledAt: string | null;
  unsettledAt: string | null;
  /** Sandbox posture at creation: null for sessions recorded before tracking. */
  sandboxDisabled: boolean | null;
  /** Which agent provider owns this session (`muse`, `codex`, `claude`, `gemini`, `copilot`, `api`, ...). */
  providerId: ProviderId;
  /** The profile a session was created under; null for the provider's default login. Set once, never changed. */
  accountId: string | null;
  /** Managed host posture (`coding` or `voice`) when pinned to a dedicated host; null for standard coding sessions. */
  hostPosture: HostPosture | null;
}

export type HostPosture = "coding" | "voice" | "orchestrator-ro" | "orchestrator-rw";
export type SettledOverride = "settled" | "active";

function normalizeHostPosture(value: unknown): HostPosture | null {
  return value === "coding" || value === "voice" || value === "orchestrator-ro" || value === "orchestrator-rw"
    ? value
    : null;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecordSessionInput {
  id: string;
  projectId: number;
  generalWorkspace?: string;
  title?: string;
  titleSource?: TitleSource;
  modelId?: string | null;
  chosenModelId?: string | null;
  origin?: string;
  turnCount?: number;
  createdAt?: string;
  activityAt?: string;
  sandboxDisabled?: boolean | null;
  providerId?: ProviderId;
  accountId?: string | null;
  hostPosture?: HostPosture | null;
}

export interface SessionPatch {
  title?: string;
  titleSource?: TitleSource;
  archived?: boolean;
  modelId?: string | null;
  chosenModelId?: string | null;
  turnCount?: number;
  activityAt?: string;
  status?: string;
  settledOverride?: SettledOverride | null;
  settledAt?: string | null;
  unsettledAt?: string | null;
  hostPosture?: HostPosture | null;
  providerId?: string;
  accountId?: string | null;
}

export const PLACEHOLDER_TITLE = "New thread" as const;

export interface TitleSettings {
  enabled: boolean;
  modelId: string | null;
}

export const DEFAULT_TITLE_SETTINGS: TitleSettings = { enabled: true, modelId: null };

export interface SandboxSettings {
  disabled: boolean;
}

export const DEFAULT_SANDBOX_SETTINGS: SandboxSettings = { disabled: false };

export interface YoloSettings {
  enabled: boolean;
}

export const DEFAULT_YOLO_SETTINGS: YoloSettings = { enabled: false };

function nowIso(): string {
  const currentIsoTimestamp = new Date().toISOString();
  return currentIsoTimestamp;
}

function displayNameFor(targetDirectory: string): string {
  const normalized = targetDirectory.replace(/[\\/]+$/, "");
  const segments = normalized.split(/[\\/]/);
  return segments[segments.length - 1] || normalized;
}

function isTitleSource(val: unknown): val is TitleSource {
  return val === "placeholder" || val === "auto" || val === "user";
}

const SCHEMA: string = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cwd TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL DEFAULT 'New session',
  status TEXT NOT NULL DEFAULT 'active',
  turn_count INTEGER NOT NULL DEFAULT 0,
  model_id TEXT,
  origin TEXT NOT NULL DEFAULT 'ancilla',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  status TEXT NOT NULL DEFAULT 'running',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  ord INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'image',
  width INTEGER,
  height INTEGER,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shell_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  command TEXT NOT NULL,
  exit_code INTEGER,
  output TEXT NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  model_id TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_coverage (
  session_id TEXT PRIMARY KEY,
  complete INTEGER NOT NULL,
  checked_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subscription_usage (
  scope TEXT PRIMARY KEY,
  observed_at_ms INTEGER NOT NULL,
  usage TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS research_runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), command_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, question TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL,
  report TEXT, failure TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT);
CREATE TABLE IF NOT EXISTS research_events (
  run_id TEXT NOT NULL REFERENCES research_runs(id), seq INTEGER NOT NULL, type TEXT NOT NULL,
  at TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (run_id, seq));
CREATE TABLE IF NOT EXISTS research_workers (
  run_id TEXT NOT NULL REFERENCES research_runs(id), worker_session_id TEXT NOT NULL,
  round INTEGER NOT NULL, agent_id INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (run_id, worker_session_id));
CREATE TABLE IF NOT EXISTS provider_accounts (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  runtime_override TEXT,
  binary_path TEXT,
  custom_args_json TEXT,
  api_kind TEXT,
  api_base_url TEXT,
  secret_key_id TEXT,
  strip_ambient_keys INTEGER NOT NULL DEFAULT 1,
  default_model_id TEXT,
  custom_models_json TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS session_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  method TEXT NOT NULL,
  params TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE TABLE IF NOT EXISTS deleted_sessions (
  session_id TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orchestrator_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  command_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  prompt TEXT NOT NULL,
  config TEXT NOT NULL,
  blueprint TEXT NOT NULL,
  state TEXT NOT NULL,
  synthesis TEXT,
  failure TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS orchestrator_hedge_policies (
  session_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orchestrator_txn_leases (
  lease_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestrator_runs(id) ON DELETE CASCADE,
  repo_root TEXT NOT NULL,
  git_common_dir TEXT,
  txn_mode TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  links_manifest_json TEXT NOT NULL DEFAULT '[]',
  base_commit TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  cleaned_at TEXT
);
CREATE TABLE IF NOT EXISTS orchestrator_harbor_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestrator_runs(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  isolation_tier TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  executed_tests INTEGER,
  passed_tests INTEGER,
  baseline_tests INTEGER,
  tampered_paths_json TEXT NOT NULL DEFAULT '[]',
  host_escape_detected INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orchestrator_calibration (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  harbor_passes INTEGER NOT NULL DEFAULT 0,
  brier_sum REAL NOT NULL DEFAULT 0.0,
  mean_tokens REAL NOT NULL DEFAULT 0.0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orchestrator_events (
  run_id TEXT NOT NULL REFERENCES orchestrator_runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_shell_runs_session ON shell_runs(session_id, at);
CREATE INDEX IF NOT EXISTS idx_usage_at ON usage(at);
CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session_id);
CREATE INDEX IF NOT EXISTS idx_usage_twin ON usage(session_id, turn_id);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_attachments_session ON attachments(session_id, turn_id);
CREATE INDEX IF NOT EXISTS idx_research_runs_session ON research_runs(session_id);
CREATE INDEX IF NOT EXISTS idx_research_events_run ON research_events(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_orchestrator_runs_session ON orchestrator_runs(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orch_txn_leases_status ON orchestrator_txn_leases(status, created_at);
CREATE INDEX IF NOT EXISTS idx_orch_harbor_run ON orchestrator_harbor_runs(run_id, artifact_id);
CREATE INDEX IF NOT EXISTS idx_orch_events_run ON orchestrator_events(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_provider_accounts_provider ON provider_accounts(provider_id);
CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id, seq);
`;

const MIGRATIONS: { table: string; column: string; ddl: string }[] = [
  { table: "projects", column: "hidden", ddl: "ALTER TABLE projects ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0" },
  { table: "projects", column: "position", ddl: "ALTER TABLE projects ADD COLUMN position INTEGER" },
  { table: "sessions", column: "title_source", ddl: "ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'placeholder'" },
  { table: "sessions", column: "activity_at", ddl: "ALTER TABLE sessions ADD COLUMN activity_at TEXT" },
  { table: "sessions", column: "archived", ddl: "ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "settled_override", ddl: "ALTER TABLE sessions ADD COLUMN settled_override TEXT" },
  { table: "sessions", column: "settled_at", ddl: "ALTER TABLE sessions ADD COLUMN settled_at TEXT" },
  { table: "sessions", column: "unsettled_at", ddl: "ALTER TABLE sessions ADD COLUMN unsettled_at TEXT" },
  { table: "sessions", column: "sandbox_disabled", ddl: "ALTER TABLE sessions ADD COLUMN sandbox_disabled INTEGER" },
  { table: "sessions", column: "account_id", ddl: "ALTER TABLE sessions ADD COLUMN account_id TEXT" },
  { table: "projects", column: "default_account_id", ddl: "ALTER TABLE projects ADD COLUMN default_account_id TEXT" },
  { table: "sessions", column: "chosen_model_id", ddl: "ALTER TABLE sessions ADD COLUMN chosen_model_id TEXT" },
  { table: "projects", column: "parent_id", ddl: "ALTER TABLE projects ADD COLUMN parent_id INTEGER REFERENCES projects(id)" },
  { table: "research_runs", column: "report_path", ddl: "ALTER TABLE research_runs ADD COLUMN report_path TEXT" },
  { table: "usage", column: "at_source", ddl: "ALTER TABLE usage ADD COLUMN at_source TEXT" },
  { table: "sessions", column: "provider_id", ddl: "ALTER TABLE sessions ADD COLUMN provider_id TEXT NOT NULL DEFAULT 'muse'" },
  { table: "projects", column: "default_provider_id", ddl: "ALTER TABLE projects ADD COLUMN default_provider_id TEXT NOT NULL DEFAULT 'muse'" },
  { table: "projects", column: "provider_override", ddl: "ALTER TABLE projects ADD COLUMN provider_override INTEGER NOT NULL DEFAULT 0; UPDATE projects SET provider_override = 1 WHERE default_provider_id != 'muse' OR default_account_id IS NOT NULL" },
  { table: "sessions", column: "general_workspace", ddl: "ALTER TABLE sessions ADD COLUMN general_workspace TEXT" },
  { table: "usage", column: "provider_id", ddl: "ALTER TABLE usage ADD COLUMN provider_id TEXT NOT NULL DEFAULT 'muse'" },
  { table: "sessions", column: "host_posture", ddl: "ALTER TABLE sessions ADD COLUMN host_posture TEXT" },
  { table: "projects", column: "custom_name", ddl: "ALTER TABLE projects ADD COLUMN custom_name INTEGER NOT NULL DEFAULT 0" },
];

const LEGACY_LOCAL_MODEL_RE =
  /(?:^|[-_./:])(gguf|ggml|exl2|mlx|ollama|awq|gptq|qwen4|qwen38|qwen3\.8|nariq|inkling|cellgemma|medgemma|flux-1-dev|kandinsky-imagesr)(?:$|[-_./:])|^(?:ancilla-|unsloth\/|mlx-community\/|lmstudio-community\/|bartowski\/|atomicchat\/|nari-labs\/|thinkingmachines\/)/i;
const LEGACY_CLOUD_QWEN3_RE =
  /^(?:(?:alibaba|qwen|dashscope)\/)?qwen3(?:\.\d+)?-(?:max|plus|turbo|flash|coder-plus|coder-flash)(?:$|[-_./:])/i;
const LEGACY_LOCAL_QWEN3_RE = /(?:^|[-_./:])qwen3(?:$|[-_./:])/i;

/**
 * Infers the true provider for legacy SQLite usage rows migrated with `DEFAULT 'muse'`
 * (including orphaned rows whose session was deleted) when `model_id` clearly belongs
 * to a local model or a third-party provider.
 */
export function inferLegacyProviderFromModel(modelId: string | null | undefined): ProviderId | null {
  const trimmed = (modelId ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === "unknown") return null;
  if (trimmed.startsWith("muse-")) return "muse";
  if (LEGACY_LOCAL_MODEL_RE.test(trimmed)) return "api";
  if (LEGACY_LOCAL_QWEN3_RE.test(trimmed) && !LEGACY_CLOUD_QWEN3_RE.test(trimmed)) return "api";
  if (/^(?:openai\/)?(?:gpt-|o[134](?:-|$)|codex)/.test(trimmed)) return "codex";
  if (/^(?:anthropic\/)?claude-/.test(trimmed)) return "claude";
  if (/^(?:google\/)?(?:gemini-|gemma-)/.test(trimmed)) return "gemini";
  if (/^(?:moonshot(?:ai)?\/)?kimi-/.test(trimmed)) return "kimi";
  if (LEGACY_CLOUD_QWEN3_RE.test(trimmed)) return "qwen";
  if (
    /^(?:deepseek\/|mistralai\/|x-ai\/|xai\/|meta-llama\/|openrouter\/)/.test(trimmed) ||
    /^(?:deepseek-|mistral-|codestral|devstral|mixtral-|grok-)/.test(trimmed)
  ) {
    return "api";
  }
  return null;
}

type Row = Record<string, string | number | null>;

export interface AttachmentRecord {
  id: string;
  sessionId: string;
  turnId: string | null;
  ord: number;
  name: string;
  mediaType: string;
  kind: "image" | "file";
  width: number | null;
  height: number | null;
  createdAt: string;
}

export interface AddAttachmentInput {
  id: string;
  sessionId: string;
  turnId: string | null;
  ord: number;
  name: string;
  mediaType: string;
  kind: "image" | "file";
  width?: number | null;
  height?: number | null;
  bytes: Uint8Array;
}

export interface ShellRunRecord {
  id: string;
  sessionId: string;
  command: string;
  exitCode: number | null;
  output: string;
  truncated: boolean;
  durationMs: number | null;
  at: string;
}

export type UsageAtSource = "live" | "replay" | "estimate";

export interface UsageCall {
  key: string;
  sessionId: string;
  turnId: string | null;
  modelId: string | null;
  providerId?: ProviderId;
  promptTokens: number;
  outputTokens: number;
  inputTokens: number;
  cachedTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  durationMs: number | null;
  at: string;
  atSource?: UsageAtSource;
}

export interface UsageRow extends Omit<UsageCall, "atSource" | "providerId"> {
  providerId: ProviderId;
  atSource: "live" | "replay" | null;
  sessionTitle: string | null;
  projectCwd: string | null;
  origin: string | null;
  archived: boolean;
  accountId: string | null;
}

export interface UsageCoverage {
  countedThreads: number;
  partialThreads: number;
  uncountedThreads: number;
}

const LEGACY_REPAIR_DAYS = 6 / 24;
const USAGE_COVERAGE_RECHECK_MS = 60_000;

export interface ResearchRunRecord {
  id: string;
  sessionId: string;
  commandId: string;
  status: ResearchStatus;
  question: string;
  config: ResearchConfig;
  state: ResearchRunState | null;
  report: string | null;
  failure: string | null;
  reportPath: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface CreateResearchRunInput {
  id: string;
  sessionId: string;
  commandId: string;
  question: string;
  config: ResearchConfig;
  status?: ResearchStatus;
  createdAt?: string;
}

export interface ResearchRunPatch {
  status?: ResearchStatus;
  state?: ResearchRunState | null;
  report?: string | null;
  failure?: string | null;
  reportPath?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
}

export function researchStateProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value === null ? null : "state is not an object";
  }
  const record = value as Record<string, unknown>;
  if (record["version"] !== 1) {
    return `state version ${JSON.stringify(record["version"] ?? null)} is not 1`;
  }
  for (const field of ["rounds", "registry", "curated", "notes"]) {
    if (!Array.isArray(record[field])) {
      return `state.${field} is not an array`;
    }
  }
  return null;
}

export function readResearchState(value: unknown): ResearchRunState | null {
  return value !== null && researchStateProblem(value) === null ? (value as ResearchRunState) : null;
}

export interface ResearchWorkerRecord {
  runId: string;
  workerSessionId: string;
  round: number;
  agentId: number;
  status: "working" | WorkerStatus;
}

function toAttachment(row: Row): AttachmentRecord {
  const attRecord: AttachmentRecord = {
    id: String(row["id"]),
    sessionId: String(row["session_id"]),
    turnId: row["turn_id"] === null ? null : String(row["turn_id"]),
    ord: Number(row["ord"] ?? 0),
    name: String(row["name"]),
    mediaType: String(row["media_type"]),
    kind: row["kind"] === "file" ? "file" : "image",
    width: row["width"] === null ? null : Number(row["width"]),
    height: row["height"] === null ? null : Number(row["height"]),
    createdAt: String(row["created_at"]),
  };
  return attRecord;
}

export const BOOT_BUSY_TIMEOUT_MS = 5000;
export const STEADY_BUSY_TIMEOUT_MS = 100;

export interface AncillaStoreOptions {
  bootBusyTimeoutMs?: number;
  busyTimeoutMs?: number;
  /** `rollback` keeps SQLite's rollback journal, for a data folder where the write-ahead log cannot work (a network share). */
  journal?: "wal" | "rollback";
}

export function isStoreBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = (error as { errcode?: unknown }).errcode;
  if (typeof code === "number") {
    const primary = code & 0xff;
    return primary === 5 || primary === 6;
  }
  return /database (table )?is locked/i.test(error instanceof Error ? error.message : "");
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

export class AncillaStore {
  private readonly db: DatabaseSync;
  private transactionDepth = 0;
  /** Whether the database is in WAL, where a commit can leave out its flush without putting the file at risk. */
  private wal = false;

  constructor(path = ":memory:", options: AncillaStoreOptions = {}) {
    this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    try {
      this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.bootBusyTimeoutMs ?? BOOT_BUSY_TIMEOUT_MS))}`);
      this.assertForeignKeys();
      // Leaving WAL comes first: where its log cannot work, nothing may open it the ordinary way.
      if (options.journal === "rollback") this.leaveWal();
      this.transaction(() => {
        this.db.exec(SCHEMA);
        this.migrate();
      });
      this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? STEADY_BUSY_TIMEOUT_MS))}`);
      // Entering WAL comes after the schema, whose transaction has waited out a last owner still closing the file.
      if (options.journal !== "rollback") this.enterWal();
      // Said outright: a build of SQLite may start a WAL connection at NORMAL.
      this.db.exec("PRAGMA synchronous = FULL");
      this.wal = this.connectionInfo().journalMode === "wal";
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  connectionInfo(): { foreignKeys: boolean; busyTimeoutMs: number; journalMode: string; synchronous: number } {
    const wait = this.db.prepare("PRAGMA busy_timeout").get() as Row | undefined;
    const journal = this.db.prepare("PRAGMA journal_mode").get() as Row | undefined;
    const level = this.db.prepare("PRAGMA synchronous").get() as Row | undefined;
    return {
      foreignKeys: this.foreignKeysOn(),
      busyTimeoutMs: Number(wait?.["timeout"] ?? 0),
      journalMode: String(journal?.["journal_mode"] ?? ""),
      synchronous: Number(level?.["synchronous"] ?? -1),
    };
  }

  private foreignKeysOn(): boolean {
    const fk = this.db.prepare("PRAGMA foreign_keys").get() as Row | undefined;
    return Number(fk?.["foreign_keys"] ?? 0) === 1;
  }

  private assertForeignKeys(): void {
    if (!this.foreignKeysOn()) {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
    if (!this.foreignKeysOn()) {
      throw new Error("AncillaStore: SQLite would not turn foreign key checks on.");
    }
  }

  /**
   * WAL flushes once a commit where the rollback journal flushes four times, and a reader in another process (a
   * backup) no longer makes a commit fail. The mode is kept in the file. A switch that cannot be made now (another
   * connection holds the database) leaves the journal as it was until a later start.
   */
  private enterWal(): void {
    try {
      this.db.prepare("PRAGMA journal_mode = WAL").get();
    } catch {
      /* the database is as it was */
    }
  }

  private leaveWal(): void {
    // Exclusive locking reads a log without the shared memory beside it, which is what such a file system lacks.
    this.db.exec("PRAGMA locking_mode = EXCLUSIVE");
    try {
      this.db.prepare("PRAGMA journal_mode = DELETE").get();
    } catch {
      /* another connection holds it: it stays in WAL until a later start */
    } finally {
      this.db.exec("PRAGMA locking_mode = NORMAL");
    }
  }

  /**
   * Runs a write that a power cut or an operating system crash may take back; a crash or a kill of this process takes
   * nothing back. It commits without flushing the log (synchronous=NORMAL), and the next durable commit flushes it
   * along with its own. Every write not run through here is flushed before it returns. Only in WAL: NORMAL with a
   * rollback journal can corrupt the file. Inside a transaction the level is that transaction's, since SQLite cannot
   * change it there.
   */
  private relaxed<T>(write: () => T): T {
    if (!this.wal || this.transactionDepth > 0) return write();
    this.db.exec("PRAGMA synchronous = NORMAL");
    try {
      return write();
    } finally {
      this.db.exec("PRAGMA synchronous = FULL");
    }
  }

  transaction<T>(fn: () => T): T {
    const outermost = this.transactionDepth === 0;
    const savepoint = `ancilla_tx_${this.transactionDepth}`;
    this.db.exec(outermost ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.transactionDepth += 1;
    let result: T;
    try {
      result = fn();
      if (isThenable(result)) {
        Promise.resolve(result).catch(() => undefined);
        throw new TypeError("AncillaStore.transaction needs a synchronous function: a transaction ends before an awaited step, so this one was rolled back.");
      }
    } catch (error) {
      this.transactionDepth -= 1;
      this.rollback(outermost, savepoint);
      throw error;
    }
    this.transactionDepth -= 1;
    try {
      this.db.exec(outermost ? "COMMIT" : `RELEASE ${savepoint}`);
    } catch (error) {
      this.rollback(outermost, savepoint);
      throw error;
    }
    return result;
  }

  private rollback(outermost: boolean, savepoint: string): void {
    try {
      if (outermost) {
        this.db.exec("ROLLBACK");
      } else {
        this.db.exec(`ROLLBACK TO ${savepoint}`);
        this.db.exec(`RELEASE ${savepoint}`);
      }
    } catch {
      // Transaction already terminated
    }
  }

  private migrate(): void {
    for (const item of MIGRATIONS) {
      const existingColumns = this.db.prepare(`PRAGMA table_info(${item.table})`).all() as Row[];
      const alreadyPresent = existingColumns.some((col) => col["name"] === item.column);
      if (!alreadyPresent) {
        this.db.exec(item.ddl);
      }
    }
    this.db.exec("UPDATE sessions SET activity_at = created_at WHERE activity_at IS NULL");
  }

  getSubscriptionUsage(scope: string): SubscriptionUsage | null {
    const row = this.db.prepare("SELECT usage FROM subscription_usage WHERE scope = ?").get(scope) as Row | undefined;
    if (!row) return null;
    try { return parseSubscriptionUsage(JSON.parse(String(row["usage"]))); } catch { return null; }
  }

  listSubscriptionUsage(prefix?: string): Array<{ scope: string; observedAtMs: number; usage: SubscriptionUsage }> {
    const rows = (
      prefix && prefix.length > 0
        ? this.db
            .prepare(
              `SELECT scope, observed_at_ms, usage FROM subscription_usage
               WHERE scope LIKE ? ESCAPE '\\'
               ORDER BY observed_at_ms DESC`,
            )
            .all(`${prefix.replace(/[\\%_]/g, "\\$&")}%`)
        : this.db
            .prepare(`SELECT scope, observed_at_ms, usage FROM subscription_usage ORDER BY observed_at_ms DESC`)
            .all()
    ) as Row[];
    const out: Array<{ scope: string; observedAtMs: number; usage: SubscriptionUsage }> = [];
    for (const row of rows) {
      const scope = String(row["scope"] ?? "");
      if (!scope) continue;
      try {
        const usage = parseSubscriptionUsage(JSON.parse(String(row["usage"])));
        if (usage) {
          out.push({ scope, observedAtMs: Number(row["observed_at_ms"] ?? usage.observedAtMs), usage });
        }
      } catch {
        /* ignore corrupt snapshot */
      }
    }
    return out;
  }

  setSubscriptionUsage(scope: string, usage: SubscriptionUsage, now: number = Date.now()): void {
    this.relaxed(() => {
      this.db.prepare(`INSERT INTO subscription_usage (scope, observed_at_ms, usage) VALUES (?, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET observed_at_ms = excluded.observed_at_ms, usage = excluded.usage
        WHERE excluded.observed_at_ms >= subscription_usage.observed_at_ms
          OR subscription_usage.observed_at_ms > ? + 300000`).run(scope, usage.observedAtMs, JSON.stringify(usage), now);
      this.db.prepare(`DELETE FROM subscription_usage WHERE scope NOT IN
        (SELECT scope FROM subscription_usage ORDER BY observed_at_ms DESC LIMIT 64)`).run();
    });
  }

  getTitleSettings(): TitleSettings {
    const found = this.db.prepare(`SELECT value FROM settings WHERE key = 'title'`).get() as Row | undefined;
    if (!found) {
      return { enabled: DEFAULT_TITLE_SETTINGS.enabled, modelId: DEFAULT_TITLE_SETTINGS.modelId };
    }
    try {
      const decoded = JSON.parse(String(found["value"])) as Partial<TitleSettings>;
      const resolved: TitleSettings = {
        enabled: typeof decoded.enabled === "boolean" ? decoded.enabled : DEFAULT_TITLE_SETTINGS.enabled,
        modelId: typeof decoded.modelId === "string" && decoded.modelId.trim().length > 0 ? decoded.modelId : null,
      };
      return resolved;
    } catch {
      return { enabled: DEFAULT_TITLE_SETTINGS.enabled, modelId: DEFAULT_TITLE_SETTINGS.modelId };
    }
  }

  setTitleSettings(patch: Partial<TitleSettings>): TitleSettings {
    const active = this.getTitleSettings();
    const updated: TitleSettings = {
      enabled: patch.enabled ?? active.enabled,
      modelId: patch.modelId !== undefined ? patch.modelId : active.modelId,
    };
    this.db
      .prepare(`INSERT INTO settings (key, value) VALUES ('title', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify(updated));
    return updated;
  }

  getSandboxSettings(): SandboxSettings {
    const found = this.db.prepare(`SELECT value FROM settings WHERE key = 'sandbox'`).get() as Row | undefined;
    if (!found) {
      return { disabled: DEFAULT_SANDBOX_SETTINGS.disabled };
    }
    try {
      const decoded = JSON.parse(String(found["value"])) as Partial<SandboxSettings>;
      const resolved: SandboxSettings = {
        disabled: typeof decoded.disabled === "boolean" ? decoded.disabled : DEFAULT_SANDBOX_SETTINGS.disabled,
      };
      return resolved;
    } catch {
      return { disabled: DEFAULT_SANDBOX_SETTINGS.disabled };
    }
  }

  setSandboxSettings(patch: Partial<SandboxSettings>): SandboxSettings {
    const active = this.getSandboxSettings();
    const updated: SandboxSettings = {
      disabled: patch.disabled ?? active.disabled,
    };
    this.db
      .prepare(`INSERT INTO settings (key, value) VALUES ('sandbox', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify(updated));
    return updated;
  }

  getYoloSettings(): YoloSettings {
    const found = this.db.prepare(`SELECT value FROM settings WHERE key = 'yolo'`).get() as Row | undefined;
    if (!found) {
      return { enabled: DEFAULT_YOLO_SETTINGS.enabled };
    }
    try {
      const decoded = JSON.parse(String(found["value"])) as Partial<YoloSettings>;
      const resolved: YoloSettings = {
        enabled: typeof decoded.enabled === "boolean" ? decoded.enabled : DEFAULT_YOLO_SETTINGS.enabled,
      };
      return resolved;
    } catch {
      return { enabled: DEFAULT_YOLO_SETTINGS.enabled };
    }
  }

  setYoloSettings(patch: Partial<YoloSettings>): YoloSettings {
    const active = this.getYoloSettings();
    const updated: YoloSettings = {
      enabled: patch.enabled ?? active.enabled,
    };
    this.db
      .prepare(`INSERT INTO settings (key, value) VALUES ('yolo', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify(updated));
    return updated;
  }

  getResearchSettings(): ResearchSettings {
    const row = this.db.prepare(`SELECT value FROM settings WHERE key = 'research'`).get() as Row | undefined;
    if (!row) {
      return { enabled: DEFAULT_RESEARCH_SETTINGS.enabled, config: resolveResearchConfig(null) };
    }
    try {
      const parsed = JSON.parse(String(row["value"])) as Partial<ResearchSettings>;
      return {
        enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_RESEARCH_SETTINGS.enabled,
        config: resolveResearchConfig(parsed.config ?? null),
      };
    } catch {
      return { enabled: DEFAULT_RESEARCH_SETTINGS.enabled, config: resolveResearchConfig(null) };
    }
  }

  setResearchSettings(patch: { enabled?: boolean; config?: Partial<ResearchConfig> | null }): ResearchSettings {
    const current = this.getResearchSettings();
    const next: ResearchSettings = {
      enabled: patch.enabled ?? current.enabled,
      config: resolveResearchConfig(patch.config ?? null, current.config),
    };
    this.db
      .prepare(`INSERT INTO settings (key, value) VALUES ('research', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify(next));
    return next;
  }

  // ---------------------------------------------------------------- deep research

  createResearchRun(input: CreateResearchRunInput): ResearchRunRecord {
    this.db
      .prepare(
        `INSERT INTO research_runs (id, session_id, command_id, status, question, config, state, report, failure, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'null', NULL, NULL, ?)`,
      )
      .run(input.id, input.sessionId, input.commandId, input.status ?? "queued", input.question, JSON.stringify(input.config), input.createdAt ?? nowIso());
    return this.getResearchRun(input.id) as ResearchRunRecord;
  }

  /** `checkpoint`: a snapshot of a run still going, which a power cut may take back: the run resumes from an earlier one. */
  updateResearchRun(id: string, patch: ResearchRunPatch, options: { checkpoint?: boolean } = {}): ResearchRunRecord | null {
    const { sets, values } = this.researchRunSets(patch);
    if (sets.length > 0) {
      values.push(id);
      const write = () => this.db.prepare(`UPDATE research_runs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
      if (options.checkpoint) this.relaxed(write);
      else write();
    }
    return this.getResearchRun(id);
  }

  private researchRunSets(patch: ResearchRunPatch): { sets: string[]; values: (string | number | null)[] } {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.state !== undefined) {
      sets.push("state = ?");
      values.push(JSON.stringify(patch.state));
    }
    if (patch.report !== undefined) {
      sets.push("report = ?");
      values.push(patch.report);
    }
    if (patch.failure !== undefined) {
      sets.push("failure = ?");
      values.push(patch.failure);
    }
    if (patch.reportPath !== undefined) {
      sets.push("report_path = ?");
      values.push(patch.reportPath);
    }
    if (patch.startedAt !== undefined) {
      sets.push("started_at = ?");
      values.push(patch.startedAt);
    }
    if (patch.endedAt !== undefined) {
      sets.push("ended_at = ?");
      values.push(patch.endedAt);
    }
    return { sets, values };
  }

  updateResearchRunIf(id: string, from: ResearchStatus[], patch: ResearchRunPatch): ResearchRunRecord | null {
    const { sets, values } = this.researchRunSets(patch);
    if (from.length === 0 || sets.length === 0) {
      return null;
    }
    const marks = from.map(() => "?").join(", ");
    const result = this.db.prepare(`UPDATE research_runs SET ${sets.join(", ")} WHERE id = ? AND status IN (${marks})`).run(...values, id, ...from);
    return Number(result.changes) > 0 ? this.getResearchRun(id) : null;
  }

  closeResearchWorkers(runId: string): number {
    const result = this.db.prepare(`UPDATE research_workers SET status = 'cancelled' WHERE run_id = ? AND status = 'working'`).run(runId);
    return Number(result.changes);
  }

  lastResearchEventAt(runId: string, excluded: string[]): string | null {
    const marks = excluded.map(() => "?").join(", ");
    const sql = `SELECT at FROM research_events WHERE run_id = ?${excluded.length > 0 ? ` AND type NOT IN (${marks})` : ""} ORDER BY seq DESC LIMIT 1`;
    const row = this.db.prepare(sql).get(runId, ...excluded) as Row | undefined;
    return row ? String(row["at"]) : null;
  }

  getResearchRun(id: string): ResearchRunRecord | null {
    const row = this.db.prepare(`SELECT * FROM research_runs WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.toResearchRun(row) : null;
  }

  getResearchRunByCommand(commandId: string): ResearchRunRecord | null {
    const row = this.db.prepare(`SELECT * FROM research_runs WHERE command_id = ?`).get(commandId) as Row | undefined;
    return row ? this.toResearchRun(row) : null;
  }

  listResearchRuns(sessionId: string): ResearchRunRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM research_runs WHERE session_id = ? ORDER BY created_at, id`)
      .all(sessionId) as Row[];
    return rows.map((row) => this.toResearchRun(row));
  }

  listRunningResearchRuns(): ResearchRunRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM research_runs WHERE status IN ('queued', 'running') ORDER BY created_at, id`)
      .all() as Row[];
    return rows.map((row) => this.toResearchRun(row));
  }

  appendResearchEvent(event: ResearchEvent): boolean {
    const payload = JSON.stringify({
      phase: event.phase,
      round: event.round,
      agentId: event.agentId,
      payload: event.payload,
    });
    const result = this.relaxed(() =>
      this.db
        .prepare(`INSERT OR IGNORE INTO research_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)`)
        .run(event.runId, event.seq, event.type, event.at, payload),
    );
    return Number(result.changes) > 0;
  }

  listResearchEvents(runId: string, afterSeq = 0, limit = 500): ResearchEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM research_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?`)
      .all(runId, afterSeq, Math.max(1, limit)) as Row[];
    return rows.map((row) => {
      let extra: Record<string, unknown> = {};
      try {
        extra = (JSON.parse(String(row["payload"])) as Record<string, unknown>) ?? {};
      } catch {
        /* a payload nobody can read is still an event */
      }
      return {
        type: String(row["type"]) as ResearchEvent["type"],
        runId: String(row["run_id"]),
        seq: Number(row["seq"]),
        at: String(row["at"]),
        phase: (extra["phase"] as ResearchEvent["phase"]) ?? null,
        round: typeof extra["round"] === "number" ? extra["round"] : null,
        agentId: typeof extra["agentId"] === "number" ? extra["agentId"] : null,
        payload: typeof extra["payload"] === "object" && extra["payload"] !== null ? (extra["payload"] as Record<string, unknown>) : {},
      };
    });
  }

  lastResearchEventSeq(runId: string): number {
    const row = this.db.prepare(`SELECT MAX(seq) AS seq FROM research_events WHERE run_id = ?`).get(runId) as Row | undefined;
    return row && row["seq"] !== null && row["seq"] !== undefined ? Number(row["seq"]) : 0;
  }

  addResearchWorker(worker: ResearchWorkerRecord): ResearchWorkerRecord {
    this.db
      .prepare(
        `INSERT INTO research_workers (run_id, worker_session_id, round, agent_id, status) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(run_id, worker_session_id) DO UPDATE SET status = excluded.status`,
      )
      .run(worker.runId, worker.workerSessionId, worker.round, worker.agentId, worker.status);
    return worker;
  }

  updateResearchWorker(runId: string, workerSessionId: string, status: ResearchWorkerRecord["status"]): void {
    this.db.prepare(`UPDATE research_workers SET status = ? WHERE run_id = ? AND worker_session_id = ?`).run(status, runId, workerSessionId);
  }

  listResearchWorkers(runId: string): ResearchWorkerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM research_workers WHERE run_id = ? ORDER BY round, agent_id`)
      .all(runId) as Row[];
    return rows.map((row) => ({
      runId: String(row["run_id"]),
      workerSessionId: String(row["worker_session_id"]),
      round: Number(row["round"]),
      agentId: Number(row["agent_id"]),
      status: String(row["status"]) as ResearchWorkerRecord["status"],
    }));
  }

  upsertProject(cwd: string): Project {
    const timestamp = nowIso();
    this.db
      .prepare(
        `INSERT INTO projects (cwd, display_name, pinned, created_at, updated_at)
         VALUES (?, ?, 0, ?, ?)
         ON CONFLICT(cwd) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(cwd, displayNameFor(cwd), timestamp, timestamp);
    return this.getProject(cwd)!;
  }

  getProject(cwd: string): Project | null {
    const statement = `SELECT p.*, ${this.projectActivitySql()} AS activity_at FROM projects p WHERE p.cwd = ?`;
    const record = this.db.prepare(statement).get(cwd) as Row | undefined;
    return record ? this.toProject(record) : null;
  }

  projectForFolder(cwd: string): Project | null {
    const folderRecord = this.db
      .prepare(`SELECT id, parent_id FROM projects WHERE cwd = ?`)
      .get(cwd) as Row | undefined;

    if (!folderRecord) return null;

    const rootProjectId =
      folderRecord["parent_id"] !== null && folderRecord["parent_id"] !== undefined
        ? Number(folderRecord["parent_id"])
        : Number(folderRecord["id"]);

    const rootProjectRow = this.db
      .prepare(`SELECT p.*, ${this.projectActivitySql()} AS activity_at FROM projects AS p WHERE p.id = ?`)
      .get(rootProjectId) as Row | undefined;

    return rootProjectRow ? this.toProject(rootProjectRow) : null;
  }

  listProjects(options: { includeHidden?: boolean } = {}): Project[] {
    const filterClause = options.includeHidden ? "" : "AND p.hidden = 0";
    const sql = `SELECT p.*, ${this.projectActivitySql()} AS activity_at
         FROM projects p WHERE p.parent_id IS NULL AND p.cwd != '' ${filterClause}
         ORDER BY p.pinned DESC, p.position IS NULL, p.position, activity_at DESC, p.id DESC`;
    const rows = this.db.prepare(sql).all() as Row[];
    return rows.map((r) => this.toProject(r));
  }

  listFolders(options: { includeHidden?: boolean; includeGeneral?: boolean } = {}): Project[] {
    const filterClause = [options.includeGeneral ? "1" : "p.cwd != ''", options.includeHidden ? "1" : "p.hidden = 0"].join(" AND ");
    const sql = `SELECT p.*, ${this.projectActivitySql()} AS activity_at FROM projects p WHERE ${filterClause} ORDER BY p.id`;
    const rows = this.db.prepare(sql).all() as Row[];
    return rows.map((r) => this.toProject(r));
  }

  addProjectFolder(projectCwd: string, folderCwd: string): Project {
    if (folderCwd.trim() === projectCwd.trim()) {
      const selfFolderMessage = "A project cannot be a folder of itself.";
      throw new ProjectFolderError(selfFolderMessage);
    }

    const targetProjectRow = this.db
      .prepare(`SELECT id, parent_id, display_name FROM projects WHERE cwd = ?`)
      .get(projectCwd) as Row | undefined;

    if (typeof targetProjectRow === "undefined") {
      const missingProjMsg = "Unknown project.";
      throw new ProjectFolderError(missingProjMsg);
    }

    if (targetProjectRow["parent_id"] !== null && targetProjectRow["parent_id"] !== undefined) {
      const parentLabel = String(targetProjectRow["display_name"]);
      throw new ProjectFolderError(`${parentLabel} is itself a folder of another project. Add the folder to that project instead.`);
    }

    void this.upsertProject(folderCwd);
    const subFolderRow = this.db
      .prepare(`SELECT id, display_name, parent_id FROM projects WHERE cwd = ?`)
      .get(folderCwd) as Row;

    if (subFolderRow["parent_id"] === targetProjectRow["id"]) {
      return this.getProject(projectCwd)!;
    }

    if (subFolderRow["parent_id"] !== null && subFolderRow["parent_id"] !== undefined) {
      const currentParent = this.db
        .prepare(`SELECT display_name FROM projects WHERE id = ?`)
        .get(subFolderRow["parent_id"]) as Row | undefined;
      const ownerLabel = currentParent?.["display_name"] ? String(currentParent["display_name"]) : "another project";
      throw new ProjectFolderError(`${String(subFolderRow["display_name"])} is already a folder of ${ownerLabel}. Remove it there first.`);
    }

    const nestedCheck = this.db
      .prepare(`SELECT COUNT(*) AS totalSub FROM projects WHERE parent_id = ?`)
      .get(subFolderRow["id"]) as Row;

    if (Number(nestedCheck["totalSub"]) > 0) {
      throw new ProjectFolderError(`${String(subFolderRow["display_name"])} is a project with folders of its own. Remove its folders first.`);
    }

    const orderQuery = this.db
      .prepare(`SELECT COALESCE(MAX(position), 0) AS maxOrder FROM projects WHERE parent_id = ?`)
      .get(targetProjectRow["id"]) as Row;
    const allocatedPosition = Number(orderQuery["maxOrder"]) + 1;

    this.db
      .prepare(`UPDATE projects SET parent_id = ?, hidden = 0, pinned = 0, position = ?, updated_at = ? WHERE id = ?`)
      .run(targetProjectRow["id"], allocatedPosition, nowIso(), subFolderRow["id"]);

    void this.setHidden(projectCwd, false);
    return this.getProject(projectCwd)!;
  }

  revealProject(cwd: string): void {
    const rootCwd = this.projectForFolder(cwd)?.cwd ?? cwd;
    this.setHidden(rootCwd, false);
  }

  removeProjectFolder(projectCwd: string, folderCwd: string): Project {
    const parentRecord = this.db
      .prepare(`SELECT id FROM projects WHERE cwd = ?`)
      .get(projectCwd) as Row | undefined;

    if (parentRecord === undefined) {
      const errDetail = "Unknown project.";
      throw new ProjectFolderError(errDetail);
    }

    const subFolderRecord = this.db
      .prepare(`SELECT id, parent_id FROM projects WHERE cwd = ?`)
      .get(folderCwd) as Row | undefined;

    if (!subFolderRecord || String(subFolderRecord["parent_id"]) !== String(parentRecord["id"])) {
      const notSubFolderMsg = "That folder is not part of this project.";
      throw new ProjectFolderError(notSubFolderMsg);
    }

    this.db
      .prepare(`UPDATE projects SET parent_id = NULL, hidden = 0, position = NULL, updated_at = ? WHERE id = ?`)
      .run(nowIso(), subFolderRecord["id"]);

    return this.getProject(projectCwd)!;
  }

  renameProject(cwd: string, displayName: string | null): Project | null {
    const existing = this.db.prepare(`SELECT id FROM projects WHERE cwd = ?`).get(cwd) as Row | undefined;
    if (!existing) {
      return null;
    }
    const trimmed = typeof displayName === "string" ? displayName.trim().slice(0, 120).trim() : "";
    const timestamp = nowIso();
    if (!trimmed) {
      this.db
        .prepare(`UPDATE projects SET display_name = ?, custom_name = 0, updated_at = ? WHERE cwd = ?`)
        .run(displayNameFor(cwd), timestamp, cwd);
    } else {
      this.db
        .prepare(`UPDATE projects SET display_name = ?, custom_name = 1, updated_at = ? WHERE cwd = ?`)
        .run(trimmed, timestamp, cwd);
    }
    return this.projectForFolder(cwd);
  }

  repointProjectFolder(oldCwd: string, newCwd: string): Project {
    return this.transaction(() => {
      if (!newCwd.trim()) {
        throw new ProjectFolderError("Folder path is required.");
      }
      const targetRow = this.db
        .prepare(`SELECT id, parent_id, hidden, display_name, custom_name FROM projects WHERE cwd = ?`)
        .get(oldCwd) as Row | undefined;
      if (!targetRow) {
        throw new ProjectFolderError("Unknown project folder.");
      }
      if (oldCwd === newCwd) {
        return this.projectForFolder(oldCwd)!;
      }

      const targetId = Number(targetRow["id"]);
      const targetParentId =
        targetRow["parent_id"] !== null && targetRow["parent_id"] !== undefined
          ? Number(targetRow["parent_id"])
          : null;
      const targetRootId = targetParentId ?? targetId;
      const targetRootRow = this.db
        .prepare(`SELECT hidden FROM projects WHERE id = ?`)
        .get(targetRootId) as Row | undefined;
      const targetVisible = Number(targetRootRow?.["hidden"] ?? 0) === 0;

      const existingRow = this.db
        .prepare(`SELECT id, parent_id, hidden, display_name FROM projects WHERE cwd = ?`)
        .get(newCwd) as Row | undefined;

      if (existingRow) {
        const existingId = Number(existingRow["id"]);
        const existingParentId =
          existingRow["parent_id"] !== null && existingRow["parent_id"] !== undefined
            ? Number(existingRow["parent_id"])
            : null;

        if (
          existingId === targetParentId ||
          existingParentId === targetId ||
          (targetParentId !== null && existingParentId === targetParentId)
        ) {
          throw new ProjectFolderError("That folder is already part of this project.");
        }

        const childCount = this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM projects WHERE parent_id = ?`)
          .get(existingId) as Row;
        if (Number(childCount["cnt"] ?? 0) > 0) {
          throw new ProjectFolderError(
            `${String(existingRow["display_name"])} is a project with folders of its own. Remove its folders first.`,
          );
        }

        if (existingParentId !== null) {
          const parentRow = this.db
            .prepare(`SELECT display_name, hidden FROM projects WHERE id = ?`)
            .get(existingParentId) as Row | undefined;
          if (!parentRow || Number(parentRow["hidden"] ?? 0) === 0) {
            const ownerLabel = parentRow?.["display_name"] ? String(parentRow["display_name"]) : "another project";
            throw new ProjectFolderError(
              `${String(existingRow["display_name"])} is already a folder of ${ownerLabel}. Remove it there first.`,
            );
          }
        }

        if (Number(existingRow["hidden"] ?? 0) === 0 && existingParentId === null && targetVisible) {
          const activeSessions = this.db
            .prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE project_id = ? AND archived = 0`)
            .get(existingId) as Row;
          if (Number(activeSessions["cnt"] ?? 0) > 0) {
            throw new ProjectFolderError("That folder is already open as another project in the sidebar.");
          }
        }

        this.db.prepare(`UPDATE sessions SET project_id = ? WHERE project_id = ?`).run(targetId, existingId);
        this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(existingId);
      }

      const timestamp = nowIso();
      this.db
        .prepare(
          `UPDATE projects
           SET cwd = ?,
               display_name = CASE WHEN custom_name = 1 THEN display_name ELSE ? END,
               hidden = 0,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(newCwd, displayNameFor(newCwd), timestamp, targetId);

      this.revealProject(newCwd);
      return this.projectForFolder(newCwd)!;
    });
  }

  mergeDuplicateProject(keepCwd: string, duplicateCwd: string): boolean {
    if (keepCwd === duplicateCwd) {
      return false;
    }
    return this.transaction(() => {
      const keepRow = this.db
        .prepare(`SELECT id, pinned, hidden, custom_name FROM projects WHERE cwd = ? AND parent_id IS NULL`)
        .get(keepCwd) as Row | undefined;
      const dupRow = this.db
        .prepare(`SELECT id, pinned, hidden, display_name, custom_name FROM projects WHERE cwd = ? AND parent_id IS NULL`)
        .get(duplicateCwd) as Row | undefined;
      if (!keepRow || !dupRow) {
        return false;
      }
      const keepId = Number(keepRow["id"]);
      const dupId = Number(dupRow["id"]);
      if (keepId === dupId) {
        return false;
      }

      const mergedPinned = Number(keepRow["pinned"] ?? 0) === 1 || Number(dupRow["pinned"] ?? 0) === 1 ? 1 : 0;
      const mergedHidden = Number(keepRow["hidden"] ?? 0) === 0 || Number(dupRow["hidden"] ?? 0) === 0 ? 0 : 1;
      const adoptCustomName = Number(keepRow["custom_name"] ?? 0) === 0 && Number(dupRow["custom_name"] ?? 0) === 1;

      this.db.prepare(`UPDATE sessions SET project_id = ? WHERE project_id = ?`).run(keepId, dupId);
      this.db.prepare(`UPDATE projects SET parent_id = ? WHERE parent_id = ?`).run(keepId, dupId);
      if (adoptCustomName) {
        this.db
          .prepare(`UPDATE projects SET pinned = ?, hidden = ?, display_name = ?, custom_name = 1, updated_at = ? WHERE id = ?`)
          .run(mergedPinned, mergedHidden, String(dupRow["display_name"]), nowIso(), keepId);
      } else {
        this.db
          .prepare(`UPDATE projects SET pinned = ?, hidden = ?, updated_at = ? WHERE id = ?`)
          .run(mergedPinned, mergedHidden, nowIso(), keepId);
      }
      this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(dupId);
      return true;
    });
  }

  promoteProjectFolder(projectCwd: string, folderCwd: string): Project {
    return this.transaction(() => {
      const rootRow = this.db
        .prepare(
          `SELECT id, cwd, display_name, custom_name, pinned, position, hidden, default_provider_id, default_account_id, provider_override, parent_id
           FROM projects WHERE cwd = ?`,
        )
        .get(projectCwd) as Row | undefined;

      if (!rootRow) {
        throw new ProjectFolderError("Unknown project.");
      }
      if (rootRow["parent_id"] !== null && rootRow["parent_id"] !== undefined) {
        throw new ProjectFolderError(`${String(rootRow["display_name"])} is itself a folder of another project.`);
      }
      if (projectCwd.trim() === folderCwd.trim()) {
        throw new ProjectFolderError("That folder is already the main folder of this project.");
      }

      const subRow = this.db
        .prepare(`SELECT id, cwd, display_name, custom_name, parent_id FROM projects WHERE cwd = ?`)
        .get(folderCwd) as Row | undefined;

      if (!subRow || Number(subRow["parent_id"]) !== Number(rootRow["id"])) {
        throw new ProjectFolderError("That folder is not part of this project.");
      }

      const rootId = Number(rootRow["id"]);
      const subId = Number(subRow["id"]);
      const rootCustom = Number(rootRow["custom_name"] ?? 0) === 1;
      const subCustom = Number(subRow["custom_name"] ?? 0) === 1;
      const transferCustomName = rootCustom && !subCustom ? 1 : 0;
      const timestamp = nowIso();

      this.db
        .prepare(
          `UPDATE projects
           SET parent_id = NULL,
               pinned = ?,
               position = ?,
               hidden = ?,
               default_provider_id = ?,
               default_account_id = ?,
               provider_override = ?,
               display_name = CASE WHEN ? = 1 AND custom_name = 0 THEN ? ELSE display_name END,
               custom_name = CASE WHEN ? = 1 AND custom_name = 0 THEN 1 ELSE custom_name END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          Number(rootRow["pinned"] ?? 0),
          rootRow["position"] ?? null,
          Number(rootRow["hidden"] ?? 0),
          String(rootRow["default_provider_id"] ?? "muse"),
          rootRow["default_account_id"] ?? null,
          Number(rootRow["provider_override"]),
          transferCustomName,
          String(rootRow["display_name"]),
          transferCustomName,
          timestamp,
          subId,
        );

      this.db
        .prepare(`UPDATE projects SET parent_id = ?, position = COALESCE(position, 0) + 1 WHERE parent_id = ? AND id <> ?`)
        .run(subId, rootId, subId);

      this.db
        .prepare(
          `UPDATE projects
           SET parent_id = ?,
               pinned = 0,
               position = 0,
               display_name = CASE WHEN ? = 1 THEN ? ELSE display_name END,
               custom_name = CASE WHEN ? = 1 THEN 0 ELSE custom_name END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(subId, transferCustomName, displayNameFor(projectCwd), transferCustomName, timestamp, rootId);

      return this.getProject(folderCwd)!;
    });
  }

  addShellRun(input: ShellRunRecord): ShellRunRecord {
    this.db
      .prepare(
        `INSERT INTO shell_runs (id, session_id, command, exit_code, output, truncated, duration_ms, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.command,
        input.exitCode ?? null,
        input.output,
        input.truncated ? 1 : 0,
        input.durationMs ?? null,
        input.at,
      );
    const savedShellRun = input;
    return savedShellRun;
  }

  listShellRuns(sessionId: string): ShellRunRecord[] {
    const records = this.db.prepare(`SELECT * FROM shell_runs WHERE session_id = ? ORDER BY at`).all(sessionId) as Row[];
    return records.map((entry) => ({
      id: String(entry["id"]),
      sessionId: String(entry["session_id"]),
      command: String(entry["command"]),
      exitCode: entry["exit_code"] === null ? null : Number(entry["exit_code"]),
      output: String(entry["output"] ?? ""),
      truncated: Number(entry["truncated"] ?? 0) === 1,
      durationMs: entry["duration_ms"] === null ? null : Number(entry["duration_ms"]),
      at: String(entry["at"]),
    }));
  }

  recordUsage(call: UsageCall): void {
    this.relaxed(() => this.storeUsage(call));
  }

  private storeUsage(call: UsageCall): void {
    const stored = this.db.prepare(`SELECT key FROM usage WHERE key = ?`).get(call.key) as Row | undefined;
    const twin = stored
      ? undefined
      : (this.db
          .prepare(
            `SELECT key FROM usage
             WHERE session_id = ? AND turn_id IS ? AND model_id IS ? AND prompt_tokens = ? AND output_tokens = ? AND duration_ms IS ?
             LIMIT 1`,
          )
          .get(
            call.sessionId,
            call.turnId ?? null,
            call.modelId ?? null,
            call.promptTokens,
            call.outputTokens,
            call.durationMs ?? null,
          ) as Row | undefined);
    const existing = stored ?? twin;
    if (existing) {
      if (call.atSource === "replay") {
        this.db
          .prepare(
            `UPDATE usage SET at = ?, at_source = 'replay'
             WHERE key = ? AND at_source IS NOT 'live' AND at > ?
               AND (at_source = 'replay' OR julianday(at) - julianday(?) > ?)`,
          )
          .run(call.at, String(existing["key"]), call.at, call.at, LEGACY_REPAIR_DAYS);
      }
      return;
    }
    this.db
      .prepare(
        `INSERT INTO usage (key, session_id, turn_id, model_id, provider_id, prompt_tokens, output_tokens, input_tokens,
           cached_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, duration_ms, at, at_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO NOTHING`,
      )
      .run(
        call.key,
        call.sessionId,
        call.turnId ?? null,
        call.modelId ?? null,
        normalizeProviderId(call.providerId ?? this.getSession(call.sessionId)?.providerId),
        call.promptTokens,
        call.outputTokens,
        call.inputTokens,
        call.cachedTokens,
        call.cacheReadTokens,
        call.cacheWriteTokens,
        call.reasoningTokens,
        call.durationMs ?? null,
        call.at,
        call.atSource === undefined ? null : call.atSource === "estimate" ? "replay" : call.atSource,
      );
  }

  setUsageCoverage(sessionId: string, complete: boolean, checkedAt: string = nowIso()): void {
    const stored = this.getUsageCoverage(sessionId);
    if (stored && stored.complete === complete && Date.parse(checkedAt) - Date.parse(stored.checkedAt) < USAGE_COVERAGE_RECHECK_MS) {
      return;
    }
    this.relaxed(() =>
      this.db
        .prepare(
          `INSERT INTO usage_coverage (session_id, complete, checked_at) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET complete = excluded.complete, checked_at = excluded.checked_at`,
        )
        .run(sessionId, complete ? 1 : 0, checkedAt),
    );
  }

  getUsageCoverage(sessionId: string): { complete: boolean; checkedAt: string } | null {
    const row = this.db.prepare(`SELECT complete, checked_at FROM usage_coverage WHERE session_id = ?`).get(sessionId) as Row | undefined;
    return row ? { complete: Number(row["complete"]) === 1, checkedAt: String(row["checked_at"]) } : null;
  }

  sumUsagePrompt(sessionId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(u.prompt_tokens), 0) AS total FROM usage u
         WHERE u.session_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM usage v
             WHERE v.session_id = u.session_id AND v.turn_id IS u.turn_id AND v.model_id IS u.model_id AND v.prompt_tokens = u.prompt_tokens
               AND v.output_tokens = u.output_tokens AND v.duration_ms IS u.duration_ms AND v.rowid < u.rowid)`,
      )
      .get(sessionId) as Row;
    return Number(row["total"] ?? 0);
  }

  usageCoverage(since: string): UsageCoverage {
    const count = (sql: string): number => Number((this.db.prepare(sql).get(since) as Row)["n"] ?? 0);
    const counted = `FROM usage u LEFT JOIN sessions s ON s.id = u.session_id
      WHERE u.at >= ? AND COALESCE(s.origin, 'ancilla') <> 'research-worker'`;
    return {
      countedThreads: count(`SELECT COUNT(DISTINCT u.session_id) AS n ${counted}`),
      partialThreads: count(
        `SELECT COUNT(DISTINCT u.session_id) AS n ${counted}
           AND EXISTS (SELECT 1 FROM usage_coverage c WHERE c.session_id = u.session_id AND c.complete = 0)`,
      ),
      uncountedThreads: count(
        `SELECT COUNT(*) AS n FROM sessions s
         WHERE s.archived = 0 AND s.turn_count > 0 AND s.origin <> 'research-worker'
           AND COALESCE(s.activity_at, s.created_at) >= ?
           AND NOT EXISTS (SELECT 1 FROM usage u WHERE u.session_id = s.id)
           AND NOT EXISTS (SELECT 1 FROM usage_coverage c WHERE c.session_id = s.id AND c.complete = 1)`,
      ),
    };
  }

  listUsage(since?: string): UsageRow[] {
    const sql = `SELECT u.*, s.title AS session_title, s.origin AS session_origin, s.archived AS session_archived,
           s.provider_id AS session_provider_id, s.account_id AS session_account_id, COALESCE(owner.cwd, p.cwd) AS project_cwd
         FROM usage u
         LEFT JOIN sessions s ON s.id = u.session_id
         LEFT JOIN projects p ON p.id = s.project_id
         LEFT JOIN projects owner ON owner.id = p.parent_id
         ${since ? "WHERE u.at >= ?" : ""}
         ORDER BY u.at`;
    const rows = this.db.prepare(sql).all(...(since ? [since] : [])) as Row[];
    return rows.map((r) => {
      const rowProvider = typeof r["provider_id"] === "string" && r["provider_id"] ? normalizeProviderId(r["provider_id"]) : null;
      const sessionProvider =
        typeof r["session_provider_id"] === "string" && r["session_provider_id"]
          ? normalizeProviderId(r["session_provider_id"])
          : null;
      const modelId = r["model_id"] === null ? null : String(r["model_id"]);
      const inferredProvider = inferLegacyProviderFromModel(modelId);
      const effectiveProvider: ProviderId =
        rowProvider && rowProvider !== "muse"
          ? rowProvider
          : sessionProvider && sessionProvider !== "muse"
            ? sessionProvider
            : (inferredProvider ?? sessionProvider ?? rowProvider ?? "muse");
      return {
        key: String(r["key"]),
        sessionId: String(r["session_id"]),
        turnId: r["turn_id"] === null ? null : String(r["turn_id"]),
        modelId,
        providerId: effectiveProvider,
        promptTokens: Number(r["prompt_tokens"] ?? 0),
        outputTokens: Number(r["output_tokens"] ?? 0),
        inputTokens: Number(r["input_tokens"] ?? 0),
        cachedTokens: Number(r["cached_tokens"] ?? 0),
        cacheReadTokens: Number(r["cache_read_tokens"] ?? 0),
        cacheWriteTokens: Number(r["cache_write_tokens"] ?? 0),
        reasoningTokens: Number(r["reasoning_tokens"] ?? 0),
        durationMs: r["duration_ms"] === null ? null : Number(r["duration_ms"]),
        at: String(r["at"]),
        atSource: r["at_source"] === "live" || r["at_source"] === "replay" ? r["at_source"] : null,
        sessionTitle: r["session_title"] === null || r["session_title"] === undefined ? null : String(r["session_title"]),
        projectCwd: r["project_cwd"] === null || r["project_cwd"] === undefined ? null : String(r["project_cwd"]),
        origin: r["session_origin"] === null || r["session_origin"] === undefined ? null : String(r["session_origin"]),
        archived: Number(r["session_archived"] ?? 0) === 1,
        accountId: r["session_account_id"] === null || r["session_account_id"] === undefined ? null : String(r["session_account_id"]),
      };
    });
  }

  listUsedProviderAccounts(): Array<{ providerId: ProviderId; accountId: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT provider_id, account_id FROM sessions
         WHERE provider_id IS NOT NULL AND provider_id != 'muse'
         UNION
         SELECT DISTINCT provider_id, NULL AS account_id FROM usage
         WHERE provider_id IS NOT NULL AND provider_id != 'muse' AND provider_id != 'api'`,
      )
      .all() as Row[];
    return rows.map((r) => ({
      providerId: normalizeProviderId(r["provider_id"]),
      accountId: r["account_id"] === null || r["account_id"] === undefined ? null : String(r["account_id"]),
    }));
  }

  setProjectOrder(cwds: string[]): void {
    const timestamp = nowIso();
    const updateStmt = this.db.prepare(`UPDATE projects SET position = ?, updated_at = ? WHERE cwd = ? AND parent_id IS NULL`);
    for (let i = 0; i < cwds.length; i++) {
      updateStmt.run(i, timestamp, cwds[i]);
    }
  }

  setPinned(cwd: string, pinned: boolean): void {
    this.db
      .prepare(`UPDATE projects SET pinned = ?, updated_at = ? WHERE cwd = ? AND parent_id IS NULL`)
      .run(pinned ? 1 : 0, nowIso(), cwd);
  }

  setHidden(cwd: string, hidden: boolean): void {
    this.db
      .prepare(
        `UPDATE projects SET hidden = ?, updated_at = ?
         WHERE cwd = ? OR parent_id = (SELECT id FROM projects WHERE cwd = ?)`,
      )
      .run(hidden ? 1 : 0, nowIso(), cwd, cwd);
  }

  /** The empty cwd owns project-free history and the default for new threads. It is never a filesystem path. */
  threadProvider(): { providerId: ProviderId; accountId: string | null } {
    const row = this.db.prepare("SELECT default_provider_id, default_account_id FROM projects WHERE cwd = ''").get();
    return { providerId: normalizeProviderId(row?.default_provider_id), accountId: typeof row?.default_account_id === "string" ? row.default_account_id : null };
  }

  /** Whether the user has explicitly selected a global new-thread provider rather than relying on the initial DB default. */
  hasExplicitThreadProvider(): boolean {
    const row = this.db.prepare("SELECT provider_override FROM projects WHERE cwd = ''").get();
    return Boolean(row && Number(row["provider_override"]) === 1);
  }

  inheritThreadProvider(cwd: string): void {
    this.db.prepare("UPDATE projects SET provider_override = 0, default_provider_id = 'muse', default_account_id = NULL WHERE cwd = ? AND cwd != ''").run(cwd);
  }

  setDefaultAccount(cwd: string, accountId: string | null): void {
    this.db
      .prepare(`UPDATE projects SET provider_override = 1, default_account_id = ?, updated_at = ? WHERE cwd = ?`)
      .run(accountId, nowIso(), cwd);
  }

  setDefaultProvider(cwd: string, providerId: ProviderId, accountId?: string | null): void {
    const normalized = normalizeProviderId(providerId);
    if (accountId !== undefined) {
      this.db
        .prepare(`UPDATE projects SET provider_override = 1, default_provider_id = ?, default_account_id = ?, updated_at = ? WHERE cwd = ?`)
        .run(normalized, accountId, nowIso(), cwd);
      return;
    }
    this.db
      .prepare(`UPDATE projects SET provider_override = 1, default_provider_id = ?, updated_at = ? WHERE cwd = ?`)
      .run(normalized, nowIso(), cwd);
  }

  clearDefaultAccount(accountId: string): void {
    this.db.prepare(`UPDATE projects SET default_account_id = NULL WHERE default_account_id = ?`).run(accountId);
  }

  // ---------------------------------------------------------------- provider accounts & session journal

  listSessionModelSelections(): { providerId: ProviderId; accountId: string | null; modelId: string }[] {
    const rows = this.db.prepare(
      "SELECT DISTINCT provider_id, account_id, COALESCE(chosen_model_id, model_id) AS model FROM sessions WHERE COALESCE(chosen_model_id, model_id, '') != '' AND provider_id IS NOT NULL",
    ).all();
    return rows.map((row) => ({ providerId: String(row.provider_id) as ProviderId, accountId: row.account_id ? String(row.account_id) : null, modelId: String(row.model) }));
  }

  listProviderAccounts(providerId?: ProviderId): ProviderAccountRecord[] {
    const rows = (providerId
      ? this.db
          .prepare(`SELECT * FROM provider_accounts WHERE provider_id = ? ORDER BY created_at, id`)
          .all(providerId)
      : this.db.prepare(`SELECT * FROM provider_accounts ORDER BY provider_id, created_at, id`).all()) as Row[];
    return rows.map((row) => this.toProviderAccount(row));
  }

  getProviderAccount(id: string): ProviderAccountRecord | null {
    const row = this.db.prepare(`SELECT * FROM provider_accounts WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.toProviderAccount(row) : null;
  }

  upsertProviderAccount(input: UpsertProviderAccountInput): ProviderAccountRecord {
    const existing = this.getProviderAccount(input.id);
    const createdAt = existing?.createdAt ?? input.createdAt ?? nowIso();
    const lastUsedAt = input.lastUsedAt !== undefined ? input.lastUsedAt : (existing?.lastUsedAt ?? null);
    const customArgs = input.customArgs ?? existing?.customArgs ?? [];
    const customModels = input.customModels ?? existing?.customModels ?? [];
    const stripAmbientKeys =
      input.stripAmbientKeys !== undefined ? input.stripAmbientKeys : (existing?.stripAmbientKeys ?? true);
    this.db
      .prepare(
        `INSERT INTO provider_accounts (
           id, provider_id, name, runtime_override, binary_path, custom_args_json,
           api_kind, api_base_url, secret_key_id, strip_ambient_keys, default_model_id,
           custom_models_json, created_at, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           provider_id = excluded.provider_id,
           name = excluded.name,
           runtime_override = excluded.runtime_override,
           binary_path = excluded.binary_path,
           custom_args_json = excluded.custom_args_json,
           api_kind = excluded.api_kind,
           api_base_url = excluded.api_base_url,
           secret_key_id = excluded.secret_key_id,
           strip_ambient_keys = excluded.strip_ambient_keys,
           default_model_id = excluded.default_model_id,
           custom_models_json = excluded.custom_models_json,
           last_used_at = excluded.last_used_at`,
      )
      .run(
        input.id,
        normalizeProviderId(input.providerId),
        input.name,
        input.runtimeOverride !== undefined ? input.runtimeOverride : (existing?.runtimeOverride ?? null),
        input.binaryPath !== undefined ? input.binaryPath : (existing?.binaryPath ?? null),
        JSON.stringify(customArgs),
        input.apiKind !== undefined ? input.apiKind : (existing?.apiKind ?? null),
        input.apiBaseUrl !== undefined ? input.apiBaseUrl : (existing?.apiBaseUrl ?? null),
        input.secretKeyId !== undefined ? input.secretKeyId : (existing?.secretKeyId ?? null),
        stripAmbientKeys ? 1 : 0,
        input.defaultModelId !== undefined ? input.defaultModelId : (existing?.defaultModelId ?? null),
        JSON.stringify(customModels),
        createdAt,
        lastUsedAt,
      );
    return this.getProviderAccount(input.id) as ProviderAccountRecord;
  }

  touchProviderAccount(id: string, at: string = nowIso()): void {
    this.db.prepare(`UPDATE provider_accounts SET last_used_at = ? WHERE id = ?`).run(at, id);
  }

  /**
   * Reassigns existing sessions, project defaults, and the global new-thread default
   * from an obsolete provider account ID to its replacement account ID.
   */
  migrateProviderAccountReferences(fromAccountId: string, toAccountId: string, toProviderId: ProviderId = "api"): number {
    if (!fromAccountId || !toAccountId || fromAccountId === toAccountId) return 0;
    const normalizedProvider = normalizeProviderId(toProviderId);
    return this.transaction(() => {
      const updatedSessions = this.db
        .prepare(`UPDATE sessions SET provider_id = ?, account_id = ? WHERE account_id = ?`)
        .run(normalizedProvider, toAccountId, fromAccountId);
      const updatedProjects = this.db
        .prepare(`UPDATE projects SET default_provider_id = ?, default_account_id = ?, updated_at = ? WHERE default_account_id = ?`)
        .run(normalizedProvider, toAccountId, nowIso(), fromAccountId);
      return Number(updatedSessions.changes) + Number(updatedProjects.changes);
    });
  }

  deleteProviderAccount(id: string): boolean {
    const existing = this.getProviderAccount(id);
    const result = this.db.prepare(`DELETE FROM provider_accounts WHERE id = ?`).run(id);
    if (Number(result.changes) > 0) {
      if (
        existing &&
        (existing.providerId === "api" || existing.providerId === "acp-custom" || existing.providerId.startsWith("acp:"))
      ) {
        const remaining = this.listProviderAccounts(existing.providerId);
        if (remaining.length === 0) {
          this.db
            .prepare(`UPDATE projects SET provider_override = 0, default_provider_id = 'muse', default_account_id = NULL WHERE default_account_id = ?`)
            .run(id);
        } else {
          this.db
            .prepare(`UPDATE projects SET default_account_id = ?, updated_at = ? WHERE default_account_id = ?`)
            .run(remaining[0]!.id, nowIso(), id);
        }
      } else {
        this.clearDefaultAccount(id);
      }
      return true;
    }
    return false;
  }

  /**
   * Whether an event is a message the user typed into a thread of their own: the one part of the journal that is
   * flushed as it is written. The prompts Ancilla gives its own workers are not the user's words.
   */
  private typedByUser(sessionId: string, params: Record<string, unknown>): boolean {
    if ((params["item"] as { kind?: unknown } | undefined)?.kind !== "userMessage") return false;
    const row = this.db.prepare("SELECT origin FROM sessions WHERE id = ?").get(sessionId) as Row | undefined;
    const origin = row?.["origin"];
    return origin !== "orchestrator-worker" && origin !== "research-worker";
  }

  appendSessionEvent(sessionId: string, method: string, params: Record<string, unknown>, at: string = nowIso()): number {
    const append = (): number => this.transaction(() => {
      const last = this.db
        .prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM session_events WHERE session_id = ?`)
        .get(sessionId) as Row;
      const seq = Number(last["seq"] ?? 0) + 1;
      const enriched = { ...params };
      if (typeof enriched["viewCursor"] !== "string") {
        enriched["viewCursor"] = `v:${sessionId}:${seq}`;
      }
      if (typeof enriched["sourceRange"] !== "object" || enriched["sourceRange"] === null) {
        enriched["sourceRange"] = { startSeq: seq, endSeq: seq };
      }
      this.db
        .prepare(`INSERT INTO session_events (session_id, seq, method, params, at) VALUES (?, ?, ?, ?, ?)`)
        .run(sessionId, seq, method, JSON.stringify(enriched), at);
      return seq;
    });
    return this.typedByUser(sessionId, params) ? append() : this.relaxed(append);
  }

  listSessionEvents(sessionId: string): StoredJournalEvent[] {
    const rows = this.db
      .prepare(`SELECT seq, method, params, at FROM session_events WHERE session_id = ? ORDER BY seq`)
      .all(sessionId) as Row[];
    return rows.map((row) => {
      let params: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(row["params"]));
        if (typeof parsed === "object" && parsed !== null) {
          params = parsed as Record<string, unknown>;
        }
      } catch {
        /* malformed event payload falls back to empty object */
      }
      return {
        seq: Number(row["seq"]),
        method: String(row["method"]),
        params,
        at: String(row["at"]),
      };
    });
  }

  listSessionEventsAfter(
    afterRowid: number,
    limit = 500,
  ): Array<StoredJournalEvent & { sessionId: string; rowid: number }> {
    const clampedAfter = Math.max(0, Math.floor(afterRowid));
    const clampedLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT e.rowid AS rowid, e.session_id, e.seq, e.method, e.params, e.at
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE e.rowid > ? AND s.origin != 'research-worker'
         ORDER BY e.rowid ASC
         LIMIT ?`,
      )
      .all(clampedAfter, clampedLimit) as Row[];
    return rows.map((row) => {
      let params: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(row["params"]));
        if (typeof parsed === "object" && parsed !== null) {
          params = parsed as Record<string, unknown>;
        }
      } catch {
        /* malformed event payload falls back to empty object */
      }
      return {
        rowid: Number(row["rowid"]),
        sessionId: String(row["session_id"]),
        seq: Number(row["seq"]),
        method: String(row["method"]),
        params,
        at: String(row["at"]),
      };
    });
  }

  listDeletedSessionIds(): string[] {
    const rows = this.db
      .prepare(`SELECT session_id FROM deleted_sessions ORDER BY deleted_at ASC`)
      .all() as Row[];
    return rows.map((row) => String(row["session_id"]));
  }

  sessionJournal(): SessionJournal {
    return {
      append: (sessionId, method, params, at) => this.appendSessionEvent(sessionId, method, params, at),
      list: (sessionId) => this.listSessionEvents(sessionId),
    };
  }

  addAttachment(input: AddAttachmentInput): AttachmentRecord {
    const insertTimestamp = nowIso();
    const insertStmt = this.db.prepare(
      `INSERT INTO attachments (
        id, session_id, turn_id, ord, name, media_type, kind, width, height, bytes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertStmt.run(
      input.id,
      input.sessionId,
      input.turnId ?? null,
      input.ord,
      input.name,
      input.mediaType,
      input.kind,
      input.width ?? null,
      input.height ?? null,
      input.bytes,
      insertTimestamp,
    );

    const inserted = this.getAttachment(input.id);
    if (!inserted) {
      throw new Error(`AncillaStore: failed to retrieve newly inserted attachment ${input.id}`);
    }
    return inserted;
  }

  listAttachments(sessionId: string): AttachmentRecord[] {
    const sql = `SELECT id, session_id, turn_id, ord, name, media_type, kind, width, height, created_at
         FROM attachments WHERE session_id = ? ORDER BY created_at, ord`;
    const rows = this.db.prepare(sql).all(sessionId) as Row[];
    return rows.map((r) => toAttachment(r));
  }

  getAttachment(id: string): AttachmentRecord | null {
    const sql = `SELECT id, session_id, turn_id, ord, name, media_type, kind, width, height, created_at
         FROM attachments WHERE id = ?`;
    const row = this.db.prepare(sql).get(id) as Row | undefined;
    if (!row) return null;
    return toAttachment(row);
  }

  readAttachment(id: string): { record: AttachmentRecord; bytes: Uint8Array } | null {
    const attachRow = this.db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as (Row & { bytes?: unknown }) | undefined;
    if (!attachRow || !(attachRow.bytes instanceof Uint8Array)) {
      return (null as null);
    }
    const record = toAttachment(attachRow);
    return { record, bytes: attachRow.bytes };
  }

  recordSession(input: RecordSessionInput): SessionRecord {
    const timestamp = nowIso();
    if (input.origin === "ancilla") {
      this.db.prepare(`DELETE FROM deleted_sessions WHERE session_id = ?`).run(input.id);
    }
    const prior = this.getSession(input.id);
    if (!prior) {
      const source = input.titleSource ?? (input.title ? "auto" : "placeholder");
      this.db
        .prepare(
          `INSERT INTO sessions (id, project_id, title, title_source, status, turn_count, model_id, chosen_model_id, origin,
             archived, sandbox_disabled, provider_id, account_id, host_posture, general_workspace, created_at, updated_at, activity_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.projectId,
          input.title ?? PLACEHOLDER_TITLE,
          source,
          input.turnCount ?? 0,
          input.modelId ?? null,
          input.chosenModelId ?? null,
          input.origin ?? "ancilla",
          input.sandboxDisabled === undefined || input.sandboxDisabled === null ? null : input.sandboxDisabled ? 1 : 0,
          normalizeProviderId(input.providerId),
          input.accountId ?? null,
          normalizeHostPosture(input.hostPosture),
          input.generalWorkspace ?? null,
          input.createdAt ?? timestamp,
          timestamp,
          input.activityAt ?? input.createdAt ?? timestamp,
        );
      const createdSession = this.getSession(input.id);
      return createdSession!;
    }

    const updates: SessionPatch = {};
    const normalizedPosture = normalizeHostPosture(input.hostPosture);
    if (prior.hostPosture === null && normalizedPosture !== null) {
      updates.hostPosture = normalizedPosture;
    }
    if (typeof input.title !== "undefined") {
      const candidateSource = input.titleSource ?? "auto";
      if (TITLE_RANK[candidateSource] >= TITLE_RANK[prior.titleSource]) {
        updates.title = input.title;
        updates.titleSource = candidateSource;
      }
    }
    if (typeof input.modelId !== "undefined" && input.modelId !== null) {
      updates.modelId = input.modelId;
    }
    if (typeof input.turnCount !== "undefined" && input.turnCount > prior.turnCount) {
      updates.turnCount = input.turnCount;
    }

    const recordedActivity = (this.db.prepare(`SELECT activity_at FROM sessions WHERE id = ?`).get(input.id) as Row | undefined)?.["activity_at"];
    if (recordedActivity === null || recordedActivity === undefined) {
      updates.activityAt = input.activityAt ?? prior.createdAt;
    } else if (input.activityAt !== undefined && input.activityAt > prior.activityAt) {
      updates.activityAt = input.activityAt;
    }

    if (prior.projectId !== input.projectId) {
      this.db.prepare(`UPDATE sessions SET project_id = ? WHERE id = ?`).run(input.projectId, input.id);
    }
    const updatedSession = this.updateSession(input.id, updates);
    return updatedSession ?? prior;
  }

  getSession(id: string): SessionRecord | null {
    const sessionRow = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as Row | undefined;
    if (!sessionRow) return null;
    return this.toSession(sessionRow);
  }

  findSession(id: string): { session: SessionRecord; cwd: string } | null {
    const sql = `SELECT s.*, p.cwd AS project_cwd FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?`;
    const record = this.db.prepare(sql).get(id) as Row | undefined;
    return record ? { session: this.toSession(record), cwd: String(record["general_workspace"] ?? record["project_cwd"]) } : null;
  }

  listSessionsByProject(projectId: number, options: { includeArchived?: boolean } = {}): SessionRecord[] {
    const archiveConstraint = options.includeArchived ? "" : "AND archived = 0";
    const sql = `SELECT * FROM sessions WHERE project_id = ? ${archiveConstraint}
         ORDER BY COALESCE(activity_at, updated_at) DESC`;
    const rows = this.db.prepare(sql).all(projectId) as Row[];
    return rows.map((r) => this.toSession(r));
  }

  updateSession(id: string, patch: SessionPatch): SessionRecord | null {
    const columns: string[] = [];
    const parameters: (string | number | null)[] = [];

    if (typeof patch.title !== "undefined") {
      columns.push("title = ?");
      parameters.push(patch.title);
    }
    if (typeof patch.titleSource !== "undefined") {
      columns.push("title_source = ?");
      parameters.push(patch.titleSource);
    }
    if (typeof patch.archived !== "undefined") {
      columns.push("archived = ?");
      parameters.push(patch.archived ? 1 : 0);
    }
    if (typeof patch.modelId !== "undefined") {
      columns.push("model_id = ?");
      parameters.push(patch.modelId);
    }
    if (typeof patch.chosenModelId !== "undefined") {
      columns.push("chosen_model_id = ?");
      parameters.push(patch.chosenModelId);
    }
    if (typeof patch.turnCount !== "undefined") {
      columns.push("turn_count = ?");
      parameters.push(patch.turnCount);
    }
    if (typeof patch.activityAt !== "undefined") {
      columns.push("activity_at = ?");
      parameters.push(patch.activityAt);
    }
    if (typeof patch.status !== "undefined") {
      columns.push("status = ?");
      parameters.push(patch.status);
    }
    if (typeof patch.settledOverride !== "undefined") {
      columns.push("settled_override = ?");
      parameters.push(patch.settledOverride);
    }
    if (typeof patch.settledAt !== "undefined") {
      columns.push("settled_at = ?");
      parameters.push(patch.settledAt);
    }
    if (typeof patch.unsettledAt !== "undefined") {
      columns.push("unsettled_at = ?");
      parameters.push(patch.unsettledAt);
    }
    if (typeof patch.hostPosture !== "undefined") {
      columns.push("host_posture = ?");
      parameters.push(patch.hostPosture);
    }
    if (typeof patch.providerId !== "undefined") {
      columns.push("provider_id = ?");
      parameters.push(normalizeProviderId(patch.providerId));
    }
    if (typeof patch.accountId !== "undefined") {
      columns.push("account_id = ?");
      parameters.push(patch.accountId);
    }

    if (columns.length > 0) {
      columns.push("updated_at = ?");
      parameters.push(nowIso());
      this.db.prepare(`UPDATE sessions SET ${columns.join(", ")} WHERE id = ?`).run(...parameters, id);
    }
    const retrieved = this.getSession(id);
    return retrieved;
  }

  moveSession(sessionId: string, targetCwd: string): { session: SessionRecord; cwd: string } | null {
    return this.transaction(() => {
      const session = this.getSession(sessionId);
      if (!session) {
        return null;
      }
      const destProj = this.upsertProject(targetCwd);
      this.revealProject(targetCwd);
      this.db
        .prepare(`UPDATE sessions SET project_id = ?, general_workspace = NULL, updated_at = ? WHERE id = ?`)
        .run(destProj.id, nowIso(), sessionId);
      return this.findSession(sessionId);
    });
  }

  isSessionDeleted(sessionId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM deleted_sessions WHERE session_id = ?`)
      .get(sessionId) as Row | undefined;
    return Boolean(row);
  }

  deleteSession(sessionId: string): boolean {
    return this.transaction(() => {
      if (!this.getSession(sessionId)) {
        return false;
      }
      this.db.prepare(`DELETE FROM research_events WHERE run_id IN (SELECT id FROM research_runs WHERE session_id = ?)`).run(sessionId);
      this.db.prepare(`DELETE FROM research_workers WHERE run_id IN (SELECT id FROM research_runs WHERE session_id = ?)`).run(sessionId);
      this.db.prepare(`DELETE FROM research_runs WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM orchestrator_runs WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM orchestrator_hedge_policies WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM turns WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM attachments WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM shell_runs WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM session_events WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM usage_coverage WHERE session_id = ?`).run(sessionId);
      this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
      this.db
        .prepare(
          `INSERT INTO deleted_sessions (session_id, deleted_at) VALUES (?, ?)
           ON CONFLICT(session_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
        )
        .run(sessionId, nowIso());
      return true;
    });
  }

  archiveSessions(sessionIds: readonly string[]): number {
    return this.transaction(() => {
      const uniqueIds = [...new Set(sessionIds.filter((id) => typeof id === "string" && id.length > 0))];
      if (uniqueIds.length === 0) {
        return 0;
      }
      const timestamp = nowIso();
      let totalChanged = 0;
      const chunkSize = 200;
      for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
        const chunk = uniqueIds.slice(offset, offset + chunkSize);
        const marks = chunk.map(() => "?").join(", ");
        const result = this.db
          .prepare(`UPDATE sessions SET archived = 1, updated_at = ? WHERE archived = 0 AND id IN (${marks})`)
          .run(timestamp, ...chunk);
        totalChanged += Number(result.changes ?? 0);
      }
      return totalChanged;
    });
  }

  listSettleCandidates(before: string): SessionRecord[] {
    const sql = `SELECT * FROM sessions
         WHERE settled_override IS NULL AND archived = 0 AND COALESCE(activity_at, updated_at) < ?`;
    const rows = this.db.prepare(sql).all(before) as Row[];
    return rows.map((r) => this.toSession(r));
  }

  registerTurn(id: string, sessionId: string): TurnRecord {
    const registerTimestamp = nowIso();
    this.db
      .prepare(
        `INSERT INTO turns (id, session_id, status, created_at, updated_at)
         VALUES (?, ?, 'running', ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(id, sessionId, registerTimestamp, registerTimestamp);
    const registeredTurn = this.getTurn(id);
    return registeredTurn;
  }

  finishTurn(id: string, sessionId: string, status: string): TurnRecord {
    return this.transaction(() => {
      const now = nowIso();
      const previous = this.db.prepare(`SELECT session_id, status FROM turns WHERE id = ?`).get(id) as Row | undefined;
      if (previous && String(previous["session_id"]) !== sessionId) {
        return this.getTurn(id);
      }
      const before = previous ? String(previous["status"]) : null;
      const counts = (before === null || before === "running" || before === "unknown") && status !== "running" && status !== "unknown";
      this.db
        .prepare(
          `INSERT INTO turns (id, session_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
        )
        .run(id, sessionId, status, now, now);
      if (counts) {
        this.db.prepare(`UPDATE sessions SET turn_count = turn_count + 1, updated_at = ?, activity_at = ? WHERE id = ?`).run(now, now, sessionId);
      }
      return this.getTurn(id);
    });
  }

  recordTurn(id: string, sessionId: string): TurnRecord {
    return this.finishTurn(id, sessionId, "completed");
  }

  updateTurnStatus(id: string, status: string): void {
    this.db
      .prepare(`UPDATE turns SET status = ?, updated_at = ? WHERE id = ?`)
      .run(status, nowIso(), id);
  }

  markRunningTurnsUnknown(): number {
    const result = this.db.prepare(`UPDATE turns SET status = 'unknown', updated_at = ? WHERE status = 'running'`).run(nowIso());
    return Number(result.changes);
  }

  turnStatus(id: string, sessionId: string): string | null {
    const row = this.db.prepare(`SELECT status FROM turns WHERE id = ? AND session_id = ?`).get(id, sessionId) as Row | undefined;
    return row ? String(row["status"]) : null;
  }

  listTurns(sessionId: string): TurnRecord[] {
    const rows = this.db.prepare(`SELECT * FROM turns WHERE session_id = ? ORDER BY id`).all(sessionId) as Row[];
    return rows.map((row) => ({
      id: String(row["id"]),
      sessionId: String(row["session_id"]),
      status: String(row["status"]),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    }));
  }

  close(): void {
    this.db.close();
  }

  private projectActivitySql(): string {
    return `COALESCE(
      (
        SELECT MAX(COALESCE(sess.activity_at, sess.updated_at))
        FROM sessions AS sess
        INNER JOIN projects AS proj ON proj.id = sess.project_id
        WHERE sess.archived = 0 AND (proj.id = p.id OR proj.parent_id = p.id)
      ),
      p.created_at
    )`;
  }

  private foldersOf(projectRow: Row): ProjectFolder[] {
    const primaryCustom = Number(projectRow["custom_name"] ?? 0) === 1;
    const primaryFolder: ProjectFolder = {
      cwd: String(projectRow["cwd"]),
      displayName: String(projectRow["display_name"]),
      ...(primaryCustom ? { customName: true } : {}),
    };
    const hasParentLink = projectRow["parent_id"] !== null && projectRow["parent_id"] !== undefined;
    if (hasParentLink) {
      return [primaryFolder];
    }

    const subRows = this.db
      .prepare(
        `SELECT cwd, display_name, custom_name
         FROM projects
         WHERE parent_id = ?
         ORDER BY (position IS NULL), position ASC, created_at ASC, id ASC`,
      )
      .all(projectRow["id"]) as Row[];

    const subFolders = subRows.map((child): ProjectFolder => ({
      cwd: String(child["cwd"]),
      displayName: String(child["display_name"]),
      ...(Number(child["custom_name"] ?? 0) === 1 ? { customName: true } : {}),
    }));

    return [primaryFolder, ...subFolders];
  }

  private getTurn(turnIdentifier: string): TurnRecord {
    const turnRow = this.db
      .prepare(`SELECT id, session_id, status, created_at, updated_at FROM turns WHERE id = ?`)
      .get(turnIdentifier) as Row | undefined;

    if (!turnRow) {
      throw new Error(`AncillaStore: unknown turn ${turnIdentifier}.`);
    }

    const turnObj: TurnRecord = {
      id: String(turnRow["id"]),
      sessionId: String(turnRow["session_id"]),
      status: String(turnRow["status"]),
      createdAt: String(turnRow["created_at"]),
      updatedAt: String(turnRow["updated_at"]),
    };
    return turnObj;
  }

  private toProject(rawRow: Row): Project {
    const rawAccount = rawRow["default_account_id"];
    const inheritsThreadProvider = rawRow["cwd"] !== "" && !Number(rawRow["provider_override"]);
    const provider = inheritsThreadProvider ? this.threadProvider() : {
      providerId: normalizeProviderId(rawRow["default_provider_id"]),
      accountId: rawAccount !== null && rawAccount !== undefined ? String(rawAccount) : null,
    };
    const createdTimestamp = String(rawRow["created_at"]);
    const activeTimestamp = String(rawRow["activity_at"] ?? createdTimestamp);

    const hasCustomName = Number(rawRow["custom_name"] ?? 0) === 1;
    const projectObj: Project = {
      id: Number(rawRow["id"]),
      cwd: String(rawRow["cwd"]),
      displayName: String(rawRow["display_name"]),
      ...(hasCustomName ? { customName: true } : {}),
      pinned: Number(rawRow["pinned"]) === 1,
      hidden: Number(rawRow["hidden"] ?? 0) === 1,
      createdAt: createdTimestamp,
      updatedAt: String(rawRow["updated_at"]),
      activityAt: activeTimestamp,
      defaultProviderId: provider.providerId,
      defaultAccountId: provider.accountId,
      inheritsThreadProvider,
      folders: this.foldersOf(rawRow),
    };
    return projectObj;
  }

  private toProviderAccount(row: Row): ProviderAccountRecord {
    const parseStringArray = (raw: unknown): string[] => {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return [];
      }
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
      } catch {
        return [];
      }
    };
    const apiKindRaw = row["api_kind"];
    const apiKind: ApiProviderKind | null =
      apiKindRaw === "openai" || apiKindRaw === "anthropic" || apiKindRaw === "google" ? apiKindRaw : null;
    return {
      id: String(row["id"]),
      providerId: normalizeProviderId(row["provider_id"]),
      name: String(row["name"]),
      runtimeOverride:
        row["runtime_override"] === null || row["runtime_override"] === undefined
          ? null
          : String(row["runtime_override"]),
      binaryPath:
        row["binary_path"] === null || row["binary_path"] === undefined ? null : String(row["binary_path"]),
      customArgs: parseStringArray(row["custom_args_json"]),
      apiKind,
      apiBaseUrl:
        row["api_base_url"] === null || row["api_base_url"] === undefined ? null : String(row["api_base_url"]),
      secretKeyId:
        row["secret_key_id"] === null || row["secret_key_id"] === undefined ? null : String(row["secret_key_id"]),
      stripAmbientKeys: Number(row["strip_ambient_keys"] ?? 1) === 1,
      defaultModelId:
        row["default_model_id"] === null || row["default_model_id"] === undefined
          ? null
          : String(row["default_model_id"]),
      customModels: parseStringArray(row["custom_models_json"]),
      createdAt: String(row["created_at"]),
      lastUsedAt:
        row["last_used_at"] === null || row["last_used_at"] === undefined ? null : String(row["last_used_at"]),
    };
  }

  createOrchestratorRun(input: {
    id: string;
    sessionId: string;
    commandId: string;
    prompt: string;
    config: OrchestratorConfig;
    blueprint: OrchestratorTeamBlueprint;
    state: OrchestratorRunView;
    createdAt?: string;
  }): OrchestratorRunRecord {
    const createdAt = input.createdAt ?? nowIso();
    this.db
      .prepare(
        `INSERT INTO orchestrator_runs
          (id, session_id, command_id, status, prompt, config, blueprint, state, synthesis, failure, created_at, started_at, ended_at)
         VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.commandId,
        input.prompt,
        JSON.stringify(input.config),
        JSON.stringify(input.blueprint),
        JSON.stringify(input.state),
        createdAt,
      );
    return this.getOrchestratorRun(input.id)!;
  }

  getOrchestratorRun(id: string): OrchestratorRunRecord | null {
    const row = this.db.prepare(`SELECT * FROM orchestrator_runs WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.toOrchestratorRun(row) : null;
  }

  getOrchestratorRunByCommand(commandId: string): OrchestratorRunRecord | null {
    const row = this.db.prepare(`SELECT * FROM orchestrator_runs WHERE command_id = ?`).get(commandId) as Row | undefined;
    return row ? this.toOrchestratorRun(row) : null;
  }

  listOrchestratorRuns(sessionId: string): OrchestratorRunRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM orchestrator_runs WHERE session_id = ? ORDER BY created_at ASC, id ASC`)
      .all(sessionId) as Row[];
    return rows.map((r) => this.toOrchestratorRun(r));
  }

  listRunningOrchestratorRuns(): OrchestratorRunRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM orchestrator_runs WHERE status IN ('queued', 'running') ORDER BY created_at ASC`)
      .all() as Row[];
    return rows.map((r) => this.toOrchestratorRun(r));
  }

  listRecentOrchestratorRuns(limit = 20): OrchestratorRunRecord[] {
    const cap = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM orchestrator_runs ORDER BY created_at DESC LIMIT ?`)
      .all(cap) as Row[];
    return rows.map((r) => this.toOrchestratorRun(r));
  }

  /** `checkpoint`: a snapshot of a run still going, which a power cut may take back: the run resumes from an earlier one. */
  updateOrchestratorRun(
    id: string,
    patch: {
      status?: OrchestratorRunStatus;
      state?: OrchestratorRunView;
      synthesis?: string | null;
      failure?: string | null;
      startedAt?: string | null;
      endedAt?: string | null;
    },
    options: { checkpoint?: boolean } = {},
  ): OrchestratorRunRecord | null {
    const cols: string[] = [];
    const params: Array<string | null> = [];
    if (patch.status !== undefined) {
      cols.push("status = ?");
      params.push(patch.status);
    }
    if (patch.state !== undefined) {
      cols.push("state = ?");
      params.push(JSON.stringify(patch.state));
    }
    if (patch.synthesis !== undefined) {
      cols.push("synthesis = ?");
      params.push(patch.synthesis);
    }
    if (patch.failure !== undefined) {
      cols.push("failure = ?");
      params.push(patch.failure);
    }
    if (patch.startedAt !== undefined) {
      cols.push("started_at = ?");
      params.push(patch.startedAt);
    }
    if (patch.endedAt !== undefined) {
      cols.push("ended_at = ?");
      params.push(patch.endedAt);
    }
    if (cols.length > 0) {
      const write = () => this.db.prepare(`UPDATE orchestrator_runs SET ${cols.join(", ")} WHERE id = ?`).run(...params, id);
      if (options.checkpoint) this.relaxed(write);
      else write();
    }
    return this.getOrchestratorRun(id);
  }

  getOrchestratorHedgeState(sessionId: string): AdaptiveHedgeControllerState | null {
    const row = this.db
      .prepare(`SELECT state FROM orchestrator_hedge_policies WHERE session_id = ?`)
      .get(sessionId) as Row | undefined;
    if (!row || row["state"] === null || row["state"] === undefined) return null;
    try {
      return parseHedgeControllerState(JSON.parse(String(row["state"])));
    } catch {
      return null;
    }
  }

  setOrchestratorHedgeState(sessionId: string, state: AdaptiveHedgeControllerState): void {
    const sanitized = parseHedgeControllerState(state) ?? createInitialHedgeState();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO orchestrator_hedge_policies (session_id, state, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(sessionId, JSON.stringify(sanitized), nowIso());
    this.db
      .prepare(
        `DELETE FROM orchestrator_hedge_policies WHERE session_id NOT IN
         (SELECT session_id FROM orchestrator_hedge_policies ORDER BY updated_at DESC, rowid DESC LIMIT 512)`,
      )
      .run();
  }

  deleteOrchestratorHedgeState(sessionId: string): void {
    this.db.prepare(`DELETE FROM orchestrator_hedge_policies WHERE session_id = ?`).run(sessionId);
  }

  insertOrchestratorTxnLease(record: OrchestratorTxnLeaseRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO orchestrator_txn_leases
          (lease_id, run_id, repo_root, git_common_dir, txn_mode, worktree_path, links_manifest_json, base_commit, status, created_at, cleaned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.leaseId,
        record.runId,
        record.repoRoot,
        record.gitCommonDir ?? null,
        record.txnMode,
        record.worktreePath,
        JSON.stringify(record.linksManifest ?? []),
        record.baseCommit ?? null,
        record.status,
        record.createdAt || nowIso(),
        record.cleanedAt ?? null,
      );
  }

  updateOrchestratorTxnLeaseStatus(
    leaseId: string,
    status: OrchestratorTxnLeaseRecord["status"],
    patch: { linksManifest?: readonly string[]; cleanedAt?: string | null } = {},
  ): void {
    const cleanedAt = patch.cleanedAt !== undefined ? patch.cleanedAt : status === "cleaned" ? nowIso() : null;
    if (patch.linksManifest !== undefined) {
      this.db
        .prepare(
          `UPDATE orchestrator_txn_leases SET status = ?, links_manifest_json = ?, cleaned_at = ? WHERE lease_id = ?`,
        )
        .run(status, JSON.stringify(patch.linksManifest), cleanedAt, leaseId);
    } else {
      this.db
        .prepare(`UPDATE orchestrator_txn_leases SET status = ?, cleaned_at = COALESCE(?, cleaned_at) WHERE lease_id = ?`)
        .run(status, cleanedAt, leaseId);
    }
  }

  listActiveOrchestratorTxnLeases(): OrchestratorTxnLeaseRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM orchestrator_txn_leases WHERE status IN ('active', 'releasing', 'orphan-failed') ORDER BY created_at ASC`,
      )
      .all() as Row[];
    return rows.map((row) => this.toOrchestratorTxnLease(row));
  }

  listOrchestratorTxnLeasesForRun(runId: string): OrchestratorTxnLeaseRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM orchestrator_txn_leases WHERE run_id = ? ORDER BY created_at ASC`)
      .all(runId) as Row[];
    return rows.map((row) => this.toOrchestratorTxnLease(row));
  }

  private toOrchestratorTxnLease(row: Row): OrchestratorTxnLeaseRecord {
    let links: string[] = [];
    try {
      const parsed = JSON.parse(String(row["links_manifest_json"] ?? "[]")) as unknown;
      if (Array.isArray(parsed)) links = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      links = [];
    }
    const modeRaw = String(row["txn_mode"]);
    const txnMode: WorkspaceTxnMode =
      modeRaw === "git-worktree" || modeRaw === "nongit-shadow" ? modeRaw : "degraded-in-place";
    const statusRaw = String(row["status"]);
    const status: OrchestratorTxnLeaseRecord["status"] =
      statusRaw === "active" || statusRaw === "releasing" || statusRaw === "cleaned" || statusRaw === "orphan-failed"
        ? statusRaw
        : "active";
    return {
      leaseId: String(row["lease_id"]),
      runId: String(row["run_id"]),
      repoRoot: String(row["repo_root"]),
      gitCommonDir: row["git_common_dir"] == null ? null : String(row["git_common_dir"]),
      txnMode,
      worktreePath: String(row["worktree_path"]),
      linksManifest: links,
      baseCommit: row["base_commit"] == null ? null : String(row["base_commit"]),
      status,
      createdAt: String(row["created_at"]),
      cleanedAt: row["cleaned_at"] == null ? null : String(row["cleaned_at"]),
    };
  }

  insertOrchestratorHarborRun(record: OrchestratorHarborRunRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO orchestrator_harbor_runs
          (id, run_id, artifact_id, stage, isolation_tier, status, exit_code, executed_tests, passed_tests, baseline_tests, tampered_paths_json, host_escape_detected, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.runId,
        record.artifactId,
        record.stage,
        record.isolationTier,
        record.status,
        record.exitCode ?? null,
        record.executedTests ?? null,
        record.passedTests ?? null,
        record.baselineTests ?? null,
        JSON.stringify(record.tamperedPaths ?? []),
        record.hostEscapeDetected ? 1 : 0,
        Math.max(0, Math.trunc(record.durationMs ?? 0)),
        record.createdAt || nowIso(),
      );
  }

  listOrchestratorHarborRuns(runId: string): OrchestratorHarborRunRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM orchestrator_harbor_runs WHERE run_id = ? ORDER BY created_at ASC, id ASC`)
      .all(runId) as Row[];
    return rows.map((row) => {
      let tamperedPaths: string[] = [];
      try {
        const parsed = JSON.parse(String(row["tampered_paths_json"] ?? "[]")) as unknown;
        if (Array.isArray(parsed)) tamperedPaths = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        tamperedPaths = [];
      }
      return {
        id: String(row["id"]),
        runId: String(row["run_id"]),
        artifactId: String(row["artifact_id"]),
        stage: (row["stage"] === "E_candidate" ? "E_candidate" : "E_strict") as HarborStage,
        isolationTier: (
          row["isolation_tier"] === "tier-a" || row["isolation_tier"] === "tier-b" || row["isolation_tier"] === "tier-c"
            ? row["isolation_tier"]
            : "tier-b"
        ) as ProviderIsolationTier,
        status: (
          row["status"] === "passed" ||
          row["status"] === "failed" ||
          row["status"] === "tampered" ||
          row["status"] === "skipped" ||
          row["status"] === "error"
            ? row["status"]
            : "error"
        ) as HarborStatus,
        exitCode: row["exit_code"] == null ? null : Number(row["exit_code"]),
        executedTests: row["executed_tests"] == null ? null : Number(row["executed_tests"]),
        passedTests: row["passed_tests"] == null ? null : Number(row["passed_tests"]),
        baselineTests: row["baseline_tests"] == null ? null : Number(row["baseline_tests"]),
        tamperedPaths,
        hostEscapeDetected: Number(row["host_escape_detected"] ?? 0) === 1,
        durationMs: Number(row["duration_ms"] ?? 0),
        createdAt: String(row["created_at"]),
      };
    });
  }

  getOrchestratorCalibration(key: string): OrchestratorCalibrationRecord | null {
    const row = this.db.prepare(`SELECT * FROM orchestrator_calibration WHERE key = ?`).get(key) as Row | undefined;
    if (!row) return null;
    return {
      key: String(row["key"]),
      attempts: Number(row["attempts"] ?? 0),
      harborPasses: Number(row["harbor_passes"] ?? 0),
      brierSum: Number(row["brier_sum"] ?? 0),
      meanTokens: Number(row["mean_tokens"] ?? 0),
      updatedAt: String(row["updated_at"]),
    };
  }

  listOrchestratorCalibrations(limit = 200): OrchestratorCalibrationRecord[] {
    const cap = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM orchestrator_calibration ORDER BY updated_at DESC LIMIT ?`)
      .all(cap) as Row[];
    return rows.map((row) => ({
      key: String(row["key"]),
      attempts: Number(row["attempts"] ?? 0),
      harborPasses: Number(row["harbor_passes"] ?? 0),
      brierSum: Number(row["brier_sum"] ?? 0),
      meanTokens: Number(row["mean_tokens"] ?? 0),
      updatedAt: String(row["updated_at"]),
    }));
  }

  recordOrchestratorCalibration(update: OrchestratorCalibrationUpdate): OrchestratorCalibrationRecord {
    const existing = this.getOrchestratorCalibration(update.key);
    const prevAttempts = existing?.attempts ?? 0;
    const nextAttempts = prevAttempts + 1;
    const nextPasses = (existing?.harborPasses ?? 0) + (update.passed ? 1 : 0);
    const clampedProb = Math.max(0, Math.min(1, Number.isFinite(update.predictedConfidence) ? update.predictedConfidence : 0.5));
    const outcome = update.passed ? 1 : 0;
    const brierDelta = (clampedProb - outcome) ** 2;
    const nextBrierSum = (existing?.brierSum ?? 0) + brierDelta;
    const tokens = Math.max(0, Number.isFinite(update.tokens) ? update.tokens : 0);
    const nextMeanTokens =
      prevAttempts > 0 ? ((existing?.meanTokens ?? 0) * prevAttempts + tokens) / nextAttempts : tokens;
    const updatedAt = update.updatedAt || nowIso();

    this.db
      .prepare(
        `INSERT OR REPLACE INTO orchestrator_calibration
          (key, attempts, harbor_passes, brier_sum, mean_tokens, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(update.key, nextAttempts, nextPasses, nextBrierSum, nextMeanTokens, updatedAt);

    return {
      key: update.key,
      attempts: nextAttempts,
      harborPasses: nextPasses,
      brierSum: nextBrierSum,
      meanTokens: nextMeanTokens,
      updatedAt,
    };
  }

  appendOrchestratorEvent(runId: string, kind: string, payload: Record<string, unknown>, createdAt = nowIso()): OrchestratorEventRecord {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM orchestrator_events WHERE run_id = ?`)
      .get(runId) as Row | undefined;
    const seq = Number(row?.["max_seq"] ?? 0) + 1;
    this.relaxed(() =>
      this.db
        .prepare(
          `INSERT INTO orchestrator_events (run_id, seq, kind, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(runId, seq, kind, JSON.stringify(payload), createdAt),
    );
    return { runId, seq, kind, payload, createdAt };
  }

  listOrchestratorEvents(runId: string, afterSeq = 0): OrchestratorEventRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM orchestrator_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC`)
      .all(runId, Math.max(0, Math.trunc(afterSeq))) as Row[];
    return rows.map((row) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(row["payload_json"] ?? "{}")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }
      return {
        runId: String(row["run_id"]),
        seq: Number(row["seq"] ?? 0),
        kind: String(row["kind"]),
        payload,
        createdAt: String(row["created_at"]),
      };
    });
  }

  private toOrchestratorRun(row: Row): OrchestratorRunRecord {
    const config = JSON.parse(String(row["config"])) as OrchestratorConfig;
    const blueprint = JSON.parse(String(row["blueprint"])) as OrchestratorTeamBlueprint;
    const state = JSON.parse(String(row["state"])) as OrchestratorRunView;
    const status = String(row["status"]) as OrchestratorRunStatus;
    const synthesis = row["synthesis"] === null || row["synthesis"] === undefined ? null : String(row["synthesis"]);
    const failure = row["failure"] === null || row["failure"] === undefined ? null : String(row["failure"]);
    const startedAt = row["started_at"] === null || row["started_at"] === undefined ? null : String(row["started_at"]);
    const endedAt = row["ended_at"] === null || row["ended_at"] === undefined ? null : String(row["ended_at"]);
    return {
      id: String(row["id"]),
      sessionId: String(row["session_id"]),
      commandId: String(row["command_id"]),
      status,
      prompt: String(row["prompt"]),
      config,
      blueprint,
      state: {
        ...state,
        status,
        synthesis: synthesis ?? state.synthesis ?? null,
        failure: failure ?? state.failure ?? null,
        startedAt: startedAt ?? state.startedAt ?? null,
        endedAt: endedAt ?? state.endedAt ?? null,
      },
      synthesis,
      failure,
      createdAt: String(row["created_at"]),
      startedAt,
      endedAt,
    };
  }

  private toResearchRun(row: Row): ResearchRunRecord {
    let config: ResearchConfig;
    try {
      config = resolveResearchConfig(JSON.parse(String(row["config"])) as Partial<ResearchConfig>);
    } catch {
      config = resolveResearchConfig(null);
    }
    let state: ResearchRunState | null = null;
    try {
      state = readResearchState(JSON.parse(String(row["state"] ?? "null")));
    } catch {
      state = null;
    }
    return {
      id: String(row["id"]),
      sessionId: String(row["session_id"]),
      commandId: String(row["command_id"]),
      status: String(row["status"]) as ResearchStatus,
      question: String(row["question"]),
      config,
      state,
      report: row["report"] === null || row["report"] === undefined ? null : String(row["report"]),
      failure: row["failure"] === null || row["failure"] === undefined ? null : String(row["failure"]),
      reportPath: row["report_path"] === null || row["report_path"] === undefined ? null : String(row["report_path"]),
      createdAt: String(row["created_at"]),
      startedAt: row["started_at"] === null || row["started_at"] === undefined ? null : String(row["started_at"]),
      endedAt: row["ended_at"] === null || row["ended_at"] === undefined ? null : String(row["ended_at"]),
    };
  }

  private toSession(row: Row): SessionRecord {
    const rawTitleSource = row["title_source"];
    const sessionObj: SessionRecord = {
      id: String(row["id"]),
      projectId: Number(row["project_id"]),
      title: String(row["title"]),
      titleSource: isTitleSource(rawTitleSource) ? rawTitleSource : "placeholder",
      status: String(row["status"]),
      turnCount: Number(row["turn_count"]),
      modelId: row["model_id"] === null ? null : String(row["model_id"]),
      chosenModelId: row["chosen_model_id"] === null || row["chosen_model_id"] === undefined ? null : String(row["chosen_model_id"]),
      origin: String(row["origin"]),
      archived: Number(row["archived"] ?? 0) === 1,
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
      activityAt: String(row["activity_at"] ?? row["updated_at"]),
      settledOverride: row["settled_override"] === "settled" || row["settled_override"] === "active" ? row["settled_override"] : null,
      settledAt: row["settled_at"] === null || row["settled_at"] === undefined ? null : String(row["settled_at"]),
      unsettledAt: row["unsettled_at"] === null || row["unsettled_at"] === undefined ? null : String(row["unsettled_at"]),
      sandboxDisabled: row["sandbox_disabled"] === null || row["sandbox_disabled"] === undefined ? null : Number(row["sandbox_disabled"]) === 1,
      providerId: normalizeProviderId(row["provider_id"]),
      accountId: row["account_id"] === null || row["account_id"] === undefined ? null : String(row["account_id"]),
      ...(typeof row["general_workspace"] === "string" ? { generalWorkspace: row["general_workspace"] } : {}),
      hostPosture: normalizeHostPosture(row["host_posture"]),
    };
    return sessionObj;
  }
}
