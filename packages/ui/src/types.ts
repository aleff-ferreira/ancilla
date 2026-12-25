// Domain types and schema contracts shared across Ancilla UI and transports
export type ApprovalMode = "allowAll" | "denyUnmatched" | "onRequest" | "promptUnmatched";
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export type IfBusy = "queue" | "steer";
export type BuiltinProviderId =
  | "muse"
  | "codex"
  | "claude"
  | "gemini"
  | "copilot"
  | "kimi"
  | "qwen"
  | "opencode"
  | "acp-custom"
  | "api";

export type ProviderId = BuiltinProviderId | `acp:${string}`;
export type ApiProviderKind = "openai" | "anthropic" | "google";
export type ProviderTransport = "msp" | "acp" | "codex-app-server" | "claude-stream-json" | "http-api";
export type ProviderAuthKind = "cli-oauth" | "device-code" | "api-key" | "none";
export type ProviderQuotaSupport = "windows" | "tier-only" | "ledger-only" | "none";

export interface ProviderCapabilities {
  transport: ProviderTransport;
  authKind: ProviderAuthKind;
  supportsResume: boolean;
  supportsFork: boolean;
  supportsCompact: boolean;
  supportsSteer: boolean;
  supportsReasoningEffort: boolean;
  supportsApprovalModes: readonly ApprovalMode[];
  supportsInteractiveQuestions: boolean;
  supportsSkills: boolean;
  supportsGoals: boolean;
  supportsSubagents: boolean;
  supportsOutputPaging: boolean;
  supportsImageAttachments: boolean;
  supportsNativeWebSearch: boolean;
  supportsBackgroundTasks?: boolean;
  quotaSupport: ProviderQuotaSupport;
}

export interface ProviderAuthStatus {
  state: "authenticated" | "unauthenticated" | "ready" | "missing-key" | "unknown";
  summary: string | null;
  email: string | null;
  planTier: string | null;
  authMethod: string | null;
}

export interface ProviderBinaryInfo {
  providerId: ProviderId;
  available: boolean;
  runtime: "posix" | "native" | "wsl" | "builtin";
  binaryPath: string | null;
  distro: string | null;
  version: string | null;
  managed?: boolean;
}

export interface ProviderAccountView {
  id: string;
  providerId: ProviderId;
  name: string;
  runtimeOverride: string | null;
  binaryPath: string | null;
  customArgs: string[];
  apiKind: ApiProviderKind | null;
  apiBaseUrl: string | null;
  hasApiKey: boolean;
  stripAmbientKeys: boolean;
  defaultModelId: string | null;
  customModels: string[];
  createdAt: string;
  lastUsedAt: string | null;
  auth?: ProviderAuthStatus;
}

export interface ProviderView {
  id: ProviderId;
  displayName: string;
  vendorName: string;
  subscriptionSummary: string;
  binaryName: string | null;
  serveArgs: readonly string[];
  loginArgs: readonly string[] | null;
  installDocsUrl: string | null;
  usageDashboardUrl: string | null;
  autoProvision?: boolean;
  supportsInAppLogin?: boolean;
  capabilities: ProviderCapabilities;
  binary: ProviderBinaryInfo;
  ambientKeyOverrides: string[];
  defaultAuth: ProviderAuthStatus;
  accounts: Array<ProviderAccountView | AccountView>;
}

export interface ProvidersCatalogView {
  providers: ProviderView[];
  accounts: ProviderAccountView[];
  ambientKeyOverrides: Record<string, string[]>;
  remoteDeployment: boolean;
  license: string;
  sourceOfferUrl: string;
}

export interface ProviderQuotaView {
  providerId: ProviderId;
  displayName: string;
  accountId: string | null;
  accountName: string | null;
  quotaSupport: ProviderQuotaSupport;
  usageDashboardUrl: string | null;
  local?: boolean;
  usage: PlanUsage | null;
}

export interface ProviderLoginResult {
  status: "preparing" | "waiting" | "done" | "interactive" | "error";
  url: string | null;
  code: string | null;
  needsCodeInput?: boolean;
  canSwitchToCodeFlow?: boolean;
  loginId: string;
  terminalCommand: string;
  message?: string;
}

export interface EnvironmentStatus {
  platform: string;
  runtime?: "posix" | "native" | "wsl";
  wslAvailable: boolean;
  defaultDistro: string | null;
  museFound: boolean;
  musePath: string | null;
  version: string;
  persistent: boolean;
}
// --- Linux desktop and setup configuration ---
/** Linux setup is performed by the authenticated server, under the current user's account. */
export interface LinuxSetupView {
  supported: boolean;
  museFound: boolean;
  installation: {
    status: "idle" | "installing" | "installed" | "error" | "cancelled";
    phase: string;
    message: string;
    attemptId: string | null;
    loginUrl: string | null;
    loginCode: string | null;
  };
  storage: {
    status: "ready" | "repairable" | "blocked" | "missing";
    path: string;
    message: string;
  };
}

/** Native Linux shell integration; absent when Ancilla runs in a browser. */
export interface LinuxDesktopStatus {
  kind: "appimage" | "package" | "development";
  menuInstalled: boolean;
  desktopShortcutInstalled: boolean;
  desktopShortcutSupported: boolean;
  canInstall: boolean;
  restartRequired: boolean;
  installedPath: string | null;
}

export type CloudRootKind =
  | "onedrive"
  | "google_drive"
  | "dropbox"
  | "icloud"
  | "box"
  | "nextcloud"
  | "wsl"
  | "network";

export interface CloudRootEntry {
  id: string;
  kind: CloudRootKind;
  label: string;
  path: string;
}

export interface CloudFolderMeta {
  version: 1;
  provider: "google_drive";
  folderId: string;
  folderName: string;
  webViewLink: string | null;
  syncedAt: string;
  fileCount: number;
}

export interface GoogleDriveFolderEntry {
  id: string;
  name: string;
  modifiedTime: string | null;
  webViewLink: string | null;
}

export interface GoogleDriveFolderList {
  connected: boolean;
  folders: GoogleDriveFolderEntry[];
  error: string | null;
}

export interface GoogleDriveSyncResult {
  cwd: string;
  project: ProjectView;
  syncedFiles: number;
  warning: string | null;
}

export interface GitHubRepoEntry {
  fullName: string;
  cloneUrl: string;
  private: boolean;
  description: string | null;
  updatedAt: string | null;
}

export interface GitHubRepoList {
  connected: boolean;
  repos: GitHubRepoEntry[];
  error?: string | null;
}

export interface ProjectFolder {
  cwd: string;
  displayName: string;
  customName?: boolean;
  cloud?: CloudFolderMeta | null;
}

export interface ThreadProvider {
  providerId: ProviderId;
  accountId: string | null;
}

export interface ProjectView {
  inheritsThreadProvider?: boolean;
  cwd: string;
  displayName: string;
  customName?: boolean;
  cloud?: CloudFolderMeta | null;
  pinned: boolean;
  activityAt: string;
  defaultProviderId?: ProviderId;
  defaultAccountId: string | null;
  folders: ProjectFolder[];
}

export interface LiveView {
  activeTurnId: string | null;
  turnStartedAt: string | null;
  pendingApprovals: number;
  pendingInputs: number;
  lastTerminal: string | null;
  lastError: string | null;
  viewHealth?: { status: string; reason: string | null } | null;
  goal?: Goal | null;
}

export interface SessionSummary {
  scope?: "general" | "project";
  sessionId: string;
  cwd: string;
  title: string;
  titleSource: "placeholder" | "auto" | "user";
  turnCount: number;
  modelId: string | null;
  origin: string;
  archived: boolean;
  createdAt: string;
  activityAt: string;
  settled: boolean;
  settledAt: string | null;
  unsettledAt: string | null;
  sandboxDisabled: boolean | null;
  providerId?: ProviderId;
  capabilities?: ProviderCapabilities;
  accountId: string | null;
  live: LiveView | null;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface WorkflowChild {
  childId: string;
  attempt: number;
  label?: string;
  phase?: string;
  status: string;
  terminal?: string;
  durationMs?: number;
  resultRef?: string;
  usage?: TokenUsage;
}

export interface MspItem {
  itemId: string;
  kind: string;
  status: string;
  revision: number;
  turnId?: string | null;
  recordedAt?: string;
  fallbackText?: string;
  text?: string;
  displayText?: string;
  steered?: boolean;
  retracted?: boolean;
  commandId?: string;
  tool?: string;
  args?: string;
  callId?: string;
  approvalId?: string;
  visibleOutput?: string;
  truncated?: boolean;
  failureKind?: string;
  failureReason?: string;
  background?: boolean;
  backgroundInitiator?: "user" | "timeout";
  summary?: string[];
  commandText?: string;
  exitCode?: number;
  exitSignal?: number;
  durationMs?: number;
  objective?: string;
  role?: string;
  controlStatus?: string;
  result?: { summary?: string; text?: string; errorKind?: string };
  usage?: TokenUsage;
  children?: WorkflowChild[];
  message?: string;
  outcome?: string;
  reason?: string;
  trigger?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  subagentId?: string;
  taskId?: string;
  workflowRunId?: string;
  entryId?: string;
  scriptId?: string;
  triggerSource?: string;
  childSessionId?: string;
  outputRef?: OutputRef;
  [key: string]: unknown;
}

export interface OutputRef {
  id: string;
  kind?: string;
  mediaType?: string;
  byteLen?: number;
  availability?: string;
}

export interface OutputRange {
  content: string;
  encoding: string;
  mediaType: string;
  offsetBytes: number;
  byteLen: number;
  eof: boolean;
}

export interface ApprovalChoice {
  choiceId: string;
  label: string;
  decision: string;
  scope: string;
  acceptsFeedback?: boolean;
  rulePreview?: string;
}

export interface ApprovalStage {
  argv: string[];
  position: number;
  totalStages: number;
}

export interface ApprovalSubject {
  kind: string;
  command?: string;
  path?: string;
  access?: string;
  host?: string;
  port?: number;
  protocol?: string;
  toolName?: string;
  target?: string;
  workspaceRoot?: string;
  stages?: ApprovalStage[];
}

export interface ApprovalRequest {
  approvalId: string;
  sessionId: string;
  availableChoices: ApprovalChoice[];
  currentRequirementId: unknown;
  subject: ApprovalSubject;
  itemId?: string;
  toolName?: string;
  toolCallId?: string;
  turnId?: string;
  rawArgs?: string;
  protectedWrite?: boolean;
  judgeEscalated?: boolean;
}

export interface UserInputOption {
  label: string;
  description?: string;
  preview?: { content: string; format: string };
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: UserInputOption[];
  selection: {
    mode: "single" | "multiple" | string;
    minSelections?: number;
    maxSelections?: number;
  };
}

export interface UserInputRequest {
  userInputId: string;
  sessionId: string;
  questions: UserInputQuestion[];
  itemId?: string;
  toolName?: string;
  turnId?: string;
  autoResolutionMs?: number;
}

export interface UserInputAnswer {
  questionId: string;
  selectedLabel?: string;
  selectedLabels?: string[];
  freeText?: string;
  note?: string;
}

export interface TodoItem {
  text: string;
  status: string;
  activeForm?: string;
}

export interface ContextUsage {
  usedTokens: number;
  windowTokens?: number;
  pressure: string;
}

export interface TokenTotals {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface Goal {
  objective: string;
  status: string;
  percentComplete: number;
  currentWork?: string;
  nextWork?: string;
}

export interface CompactResult {
  ok?: boolean;
  outcome?: "compacted" | "noop" | "failed";
  status?: string;
  noop: boolean;
  reason: string | null;
  tokensBefore?: number;
  tokensAfter?: number;
}

export interface ModelOption {
  modelId: string;
  displayLabel: string;
  description: string | null;
  isDefault: boolean;
  isActive: boolean;
  contextLimit: number | null;
  contextWindowTokens?: number | null;
  outputLimit: number | null;
  cost: {
    input: number;
    output: number;
    cached: number;
    currency: string | null;
  } | null;
  contributor: boolean;
  efforts?: ReasoningEffort[] | null;
  defaultReasoningEffort?: ReasoningEffort | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  modelFamily?: string;
  supportsReasoning?: boolean;
  ready?: boolean;
  resident?: boolean;
  residentGpus?: number[];
  activeRequests?: number;
  loading?: boolean;
  queueDepth?: number;
  effectiveContextLength?: number | null;
  estimatedVramMiB?: number | null;
  peerHostname?: string | null;
}

export interface ModelCatalogInfo {
  source: string | null;
  providerId: string | null;
  profileId: string | null;
  hostVersion: string | null;
}

export interface ModelCatalog extends ModelCatalogInfo {
  models: ModelOption[];
}

export interface ModelsStatus {
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  loadedAt: number | null;
  catalog: ModelCatalogInfo | null;
}

export interface TitleSettings {
  enabled: boolean;
  modelId: string | null;
}

export interface SandboxSettings {
  disabled: boolean;
}

export interface YoloSettings {
  enabled: boolean;
}

export interface SkillEntry {
  id: string;
  name: string;
  displayName: string;
  description: string;
  shortDescription: string | null;
  scope: string;
  activation: string;
  argumentHint?: string | null;
}

export interface SkillCatalog {
  skills: SkillEntry[];
  error: string | null;
}

export interface DirectoryListing {
  directory: string;
  parent: string | null;
  separator: "/" | "\\";
  exists: boolean;
  entries: { name: string }[];
}

export interface ShellRun {
  id: string;
  sessionId: string;
  command: string;
  exitCode: number | null;
  output: string;
  truncated: boolean;
  durationMs: number | null;
  at: string;
}
// ---------------------------------------------------------------- deep research
// Wire mirrors of `@ancilla/daemon`'s research view types (packages/daemon/src/research). The UI does not import
// the daemon package, so these are kept by hand, like SessionSummary.

export interface ResearchModelIds {
  supervisor: string | null;
  worker: string | null;
  writer: string | null;
}

export interface ResearchConfig {
  windowMinMinutes: number;
  windowMaxMinutes: number;
  maxRounds: number;
  maxParallel: number;
  workerMaxToolCalls: number;
  workerMaxSearches: number;
  workerMaxReads: number;
  workerMaxSaves: number;
  workerWallTimeMinutes: number;
  draftFirst: boolean;
  salvageFraction: number;
  tokenSoftCap: number | null;
  trace: boolean;
  models: ResearchModelIds;
}

export interface ResearchSettings {
  enabled: boolean;
  config: ResearchConfig;
}

export type ResearchStatus = "queued" | "running" | "completed" | "partial" | "failed" | "cancelled" | "interrupted";

/** The documents a report can be turned into. */
export type ResearchExportFormat = "pdf" | "docx" | "html";

/** A report turned into a document: written next to report.md, and served at `url` for a browser to download. */
export interface ResearchExport {
  /** Relative to the project folder, like `.ancilla/research/<runId>/report.pdf`. */
  path: string;
  name: string;
  size: number;
  url: string;
}
export type ResearchPhase = "scoping" | "drafting" | "researching" | "writing" | "done";
export type ResearchWorkerState = "queued" | "working" | "completed" | "failed" | "timed_out" | "cancelled";

export interface ResearchUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
}

export interface ResearchWorkerView {
  agentId: number;
  round: number;
  topic: string;
  discovery: boolean;
  state: ResearchWorkerState;
  toolCalls: number;
  searches: number;
  reads: number;
  saved: number;
  startedAt: string | null;
  endedAt: string | null;
}

/**
 * The source counts of a run: `verified` is how many can be cited. The four after `curated` say how the sources
 * were reached (opened, seen in search results only, a fetch that failed or was cut off, or listed by an earlier version that did not
 * record how) and are absent from a server that does not know provenance. `searchOnly`, `attempted` and
 * `listedEarlier` can fall while a run goes (a source seen in a search result and opened later changes count);
 * `evidence` is the one number that only grows while a run goes, the sum of how strong each source's evidence is,
 * and is absent from a server that predates it.
 */
export interface ResearchSourceCounts {
  registry: number;
  verified: number;
  curated: number;
  opened?: number;
  searchOnly?: number;
  attempted?: number;
  listedEarlier?: number;
  evidence?: number;
}

/** A DeepResearch run as the server reports it; `report` is only filled by `getResearch`. */
export interface ResearchRunView {
  runId: string;
  sessionId: string;
  status: ResearchStatus;
  phase: ResearchPhase;
  question: string;
  brief: string | null;
  round: number;
  maxRounds: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  researchDeadlineAt: string | null;
  workers: ResearchWorkerView[];
  sources: ResearchSourceCounts;
  usage: ResearchUsage;
  failure: string | null;
  /** How many times the run was resumed after an interruption; missing (an older server) reads as 0. */
  resumes?: number;
  reportAvailable: boolean;
  report: string | null;
  reportPath: string | null;
  /** Why the report has no file, when the project would not take it; the report itself is still in Ancilla. */
  reportWriteError?: string | null;
  /** True when the report was written with no citable source at all. */
  noCitableSources?: boolean;
  config: ResearchConfig;
}

export interface UsageBucket {
  day: string;
  providerId?: ProviderId;
  modelId: string;
  local?: boolean;
  calls: number;
  promptTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  durationMs: number;
}

export interface UsageThread {
  sessionId: string;
  title: string | null;
  cwd: string | null;
  providerId?: ProviderId;
  calls: number;
  promptTokens: number;
  outputTokens: number;
  cachedTokens: number;
  modelIds: string[];
  models?: Array<{
    modelId: string;
    providerId?: ProviderId;
    local?: boolean;
    calls: number;
    promptTokens: number;
    outputTokens: number;
    cachedTokens: number;
  }>;
  lastAt: string;
  kind?: "research";
  accountId?: string | null;
}

export interface UsageCoverage {
  countedThreads: number;
  partialThreads: number;
  uncountedThreads: number;
}

export interface UsageReport {
  since: string;
  days: number;
  tz?: string;
  buckets: UsageBucket[];
  threads: UsageThread[];
  coverage?: UsageCoverage;
}

export interface ViewEvent {
  method: string;
  params: Record<string, unknown>;
  at?: number;
}

export interface AttachmentView {
  id: string;
  turnId: string | null;
  name: string;
  mediaType: string;
  kind: "image" | "file";
  width: number | null;
  height: number | null;
  url: string;
}

export interface OutgoingAttachment {
  name: string;
  mediaType: string;
  base64: string;
  width?: number;
  height?: number;
}

export interface PlanWindow {
  usedPercent: number;
  resetsAtMs: number;
  windowDurationMins: number | null;
}

export interface PlanExtraLimit {
  id: string;
  name: string;
  window: PlanWindow;
  weekly: PlanWindow;
}

export interface PlanUsage {
  tier: string;
  observedAtMs: number;
  window: PlanWindow;
  weekly: PlanWindow;
  extraLimits?: PlanExtraLimit[];
}

export type PlanUsageByAccount = Record<string, PlanUsage>;
// Quota reading provenance status
export type PlanUsageStatus = "ready" | "no-host" | "unobserved" | "unavailable";

/** Account identity, observation provenance and refresh health travel with each quota reading. */
export interface PlanAccountUsage {
  accountId: string | null;
  usage: PlanUsage | null;
  planName: string | null;
  source: "meta" | "runtime" | "saved" | null;
  status: "ready" | "not-reported" | "no-subscription" | "login-required" | "unavailable" | "runtime-only";
  /** The last direct account check; a runtime event must not advance this timestamp. */
  checkedAtMs: number | null;
}

export interface PlanUsageReport {
  usage: PlanUsage | null;
  byAccount: PlanUsageByAccount;
  /** The source of `usage`, which is the latest reading across accounts. */
  accountId?: string | null;
  /** A saved reading has not been observed by a host in this server run. */
  saved?: boolean;
  savedAccountIds?: string[];
  status?: PlanUsageStatus;
  /** Includes the default login as well as named profiles, even when no quota is available. */
  accounts?: PlanAccountUsage[];
  /** Subscription & rate-limit quota windows for non-Muse providers (`codex`, `claude`, `gemini`, `copilot`, `api`). */
  providerQuotas?: ProviderQuotaView[];
}

export interface AccountView {
  id: string;
  name: string;
  hasLogin: boolean;
  email: string | null;
  lastUsedAt: string | null;
}
// --- Account credential identification ---
/** The default CLI login can live in the OS credential store or another runtime; null means unverified. */
export interface DefaultLoginIdentity {
  hasLogin: boolean | null;
  email: string | null;
}

export interface AccountsHealth {
  metaApiKeyInherited: boolean;
  defaultLogin?: DefaultLoginIdentity;
}

export type AccountLoginResult =
  | { url: string; code: string | null; loginId?: string }
  | { fallback: string };

export interface AccountLoginProgress {
  status: "preparing" | "waiting" | "interactive" | "done" | "error" | "idle";
  url?: string | null;
  code?: string | null;
  needsCodeInput?: boolean;
  canSwitchToCodeFlow?: boolean;
  terminalCommand?: string;
  message?: string;
}

export type FileKind = "text" | "markdown" | "image" | "video" | "audio" | "pdf" | "binary";

export interface FileEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size: number;
  mtimeMs: number;
}

export interface FileListing {
  path: string;
  entries: FileEntry[];
  truncated: boolean;
}

export interface FileContent {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  kind: FileKind;
  mediaType: string;
  content?: string;
  truncated: boolean;
}

export type GoalAction = "set" | "edit" | "pause" | "resume" | "clear";
export type SubagentAction = "interrupt" | "stop" | "close" | "resume" | "reopen" | "sendMessage" | "followupTask" | "readResult";
export type TaskAction = "background" | "stop" | "stopAll";
export type WorkflowAction = "cancel" | "skip" | "retry";

export interface TranscriptRuntimeState {
  status: string | null;
  activeTurnId: string | null;
  modelId: string | null;
  approvalMode: string | null;
  workspaceRoot: string | null;
  turnCount: number;
  contextUsage?: ContextUsage | null;
  tokenUsage?: TokenTotals | null;
}

export interface TranscriptLoad {
  session: SessionSummary | null;
  msp: TranscriptRuntimeState | null;
  events: ViewEvent[];
  truncated: boolean;
  attachments?: AttachmentView[];
  shellRuns?: ShellRun[];
  researchRuns?: ResearchRunView[];
  orchestratorRuns?: OrchestratorRunView[];
  pending: { approvals: ApprovalRequest[]; userInputs: UserInputRequest[] };
  readOnly: boolean;
  readOnlyReason: string | null;
  historyUnavailable?: boolean;
  pendingComplete?: boolean;
  viewHealth?: { status: string; reason: string | null } | null;
}
// ------------------------------------------------------------------------------------------------ the assistant

export type MemoryKind = "fact" | "preference" | "constraint" | "event" | "decision" | "procedure" | "commitment" | "working";
export type MemoryStatus = "active" | "superseded" | "contested" | "pending" | "deleted";
export type MemoryBasis = "explicit" | "observed" | "inferred";
export type AssistantAutonomy = "ask" | "suggest" | "act";

export interface MemoryScopeView {
  kind: "global" | "account" | "project" | "thread";
  key: string;
}

export interface MemoryItemView {
  id: string;
  kind: MemoryKind;
  scope: MemoryScopeView;
  status: MemoryStatus;
  slot: string | null;
  pinned: boolean;
  text: string;
  basis: MemoryBasis;
  confidence: number;
  observedAt: number;
  validFrom: number | null;
  validTo: number | null;
  dueAt: number | null;
  commitment: "open" | "done" | "dropped" | null;
  revalidateAfterMs: number | null;
  lastConfirmedAt: number;
  supersededBy: string | null;
  rev: number;
  identifiers: string[];
  createdAt: number;
  updatedAt: number;
}

export interface MemorySourceView {
  id: string;
  kind: string;
  excerpt: string;
  observedAt: number;
  trust: "user" | "verified" | "unverified" | "untrusted";
  sessionId?: string;
}

export interface MemoryRevisionView {
  rev: number;
  text: string;
  basis: MemoryBasis;
  actor: "capture" | "user" | "consolidation" | "task";
  reason: string;
  createdAt: number;
}

export interface MemoryDetailView {
  item: MemoryItemView;
  revisions: MemoryRevisionView[];
  sources: MemorySourceView[];
  lineage: { id: string; text: string; status: MemoryStatus; observedAt: number }[];
  /** For a waiting correction: the memories it could replace. */
  mayCorrect: { id: string; text: string }[];
}

export interface MemoryListView {
  items: MemoryItemView[];
  total: number;
  epoch: number;
}

export type AvatarForm = "halo" | "optic" | "hologram" | "critter" | "cipher";
export type VoiceArchetype = "steady" | "warm" | "dry" | "sharp" | "playful" | "formal" | "curious" | "custom";
export type CharacterPresence = "off" | "tone" | "full";

/** What a face is doing. The first is the resting one; delight and concern are brief and go back to it. */
export type AvatarMoodId = "idle" | "working" | "attention" | "delight" | "concern" | "asleep";

/**
 * A figure built from parts. Each part is named by a short id from the catalogue in `companion/figure/parts.ts`, and an id the
 * catalogue does not know draws the plain part, so a pack made by a newer Ancilla still shows in an older one. The colours
 * come from the avatar's own hue and glow, so one slider recolours any figure.
 */
export interface FigureSpec {
  body: string;
  top: string;
  eyes: string;
  mouth: string;
  mark: string;
  gear: string;
  aura: string;
  finish: string;
  /** The accent colour's hue, 0 to 359, or null for the one that suits the main hue. */
  accent: number | null;
  /** From light (0) to deep (4). */
  shade: number;
}

/**
 * What the assistant wears. A sigil is one of the forms of light above (the form, hue, glow and detail say which);
 * a companion is one of the built-in studio companions (`companion/companions/catalog.ts`); a figure is a legacy part-built
 * character; a pack is something the user drew or brought (pixel art, a picture, a sprite sheet), kept on the server.
 */
export type AvatarLookView = { kind: "sigil" } | { kind: "companion"; id: string } | { kind: "figure"; figure: FigureSpec } | { kind: "pack"; id: string; rev: number };

/** Pixel art: a square or a rectangle of coloured cells with frames for the moods. */
export interface PixelData {
  /** Cells across and down, 8 to 64. */
  w: number;
  h: number;
  /** "#rrggbb" colours, at most 32. A cell holds 0 (clear) or n, which is `palette[n - 1]`. */
  palette: string[];
  /** Each mood's frames: every frame is `w * h` cells, one byte each, in base64; `ms` is how long a frame shows. Idle is required; a mood without frames wears idle's and moves in its own way. */
  moods: Partial<Record<AvatarMoodId, { ms: number; frames: string[] }>>;
}

/** A picture, or a sprite sheet: a grid of frames in one picture, with the row that plays for each mood. */
export interface ImagePackData {
  /** The picture as a `data:image/png|webp|jpeg;base64,` URL. */
  src: string;
  /** Pixels across and down of the whole picture. */
  w: number;
  h: number;
  /** Present for a sprite sheet: its grid, and which row and how many frames of it play for each mood. */
  sheet?: { cols: number; rows: number; moods: Partial<Record<AvatarMoodId, { row: number; frames: number; ms: number }>> };
  /** Scale it without smoothing, for pixel art. */
  crisp: boolean;
}

/** A figure kept on its own, with the colour it was made in. */
export interface FigurePackData {
  figure: FigureSpec;
  hue: number;
  glow: number;
}

export type AvatarPackKind = "figure" | "pixel" | "image";

/** An avatar the user made or brought, as kept: the library on the Persona page lists these. */
export type AvatarPackView = {
  id: string;
  /** What the user calls it, up to 40 characters. */
  name: string;
  /** Size of its data, in bytes. */
  bytes: number;
  createdAt: number;
  updatedAt: number;
} & ({ kind: "figure"; data: FigurePackData } | { kind: "pixel"; data: PixelData } | { kind: "image"; data: ImagePackData });

/** An avatar without its data: what the library lists, so that opening the page does not carry every picture. */
export type AvatarPackMeta = Omit<AvatarPackView, "data">;

/** The assistant as a character: a face, a voice and a few habits. It changes how it looks and sounds, never what it may do. */
export interface AssistantCharacterView {
  /** `look` is absent on a server that predates it, and means a sigil. */
  avatar: { form: AvatarForm; hue: number; glow: number; detail: number; seed: number; look?: AvatarLookView };
  voice: { archetype: VoiceArchetype; warmth: number; humor: number; directness: number; curiosity: number; formality: number };
  callsUser: string;
  quirks: string[];
  presence: CharacterPresence;
  showBond: boolean;
  /** When the user made it theirs; null while it has the default look and voice, which is when it asks to be set up. */
  setupAt: number | null;
}

/** What the user and the assistant have shared, read off what is stored. It carries no word of any note. */
export interface AssistantBondView {
  since: number | null;
  daysTogether: number;
  remembered: number;
  replaced: number;
  finished: number;
  unchecked: number;
  milestones: { id: string; at: number }[];
}

export interface AssistantModelPreferenceView {
  providerId: ProviderId | null;
  accountId: string | null;
  modelId: string | null;
}

export interface AssistantProfileView {
  id: string;
  enabled: boolean;
  name: string;
  persona: string;
  character: AssistantCharacterView;
  communication: { verbosity: "concise" | "balanced" | "detailed"; tone: "plain" | "warm" | "formal"; language: string; notes: string };
  autonomy: AssistantAutonomy;
  policy: { allowReadOnly: boolean; allowProjectWrites: boolean; maxConcurrent: number; maxTurnsPerTask: number; maxMinutesPerTask: number; maxTasksPerDay: number };
  model?: AssistantModelPreferenceView;
  capturePaused: boolean;
  contextBudgetTokens: number;
  updatedAt: number;
}

export interface AssistantGoalView {
  id: string;
  text: string;
  priority: number;
  status: "active" | "paused" | "done";
  createdAt: number;
  updatedAt: number;
}

export interface AssistantStatusView {
  available: true;
  /** Nothing has been written yet: no file exists. */
  fresh?: boolean;
  profile: AssistantProfileView;
  goals: AssistantGoalView[];
  stats: { items: Record<MemoryStatus, number>; kinds: Record<string, number>; sources: number; revisions: number; tombstones: number; bytes: number; ftsEnabled: boolean };
  bond: AssistantBondView;
  epoch: number;
  executive?: boolean;
  tasks?: { open: number; needsYou: number; running: number; runningTitle?: string; waiting?: AssistantWaitingView[] };
}

/** A task that has stopped for the person, and why (an older server does not say). */
export interface AssistantWaitingView {
  id: string;
  title: string;
  /** `approval` a proposal, `site` / `action` / `download` a web task's question, `question` one that is not known, `change` a task on a connected account that asks before it changes something, `blocked` a task that asks what to do. */
  cause: "approval" | "site" | "action" | "download" | "question" | "change" | "blocked";
  /** Why, in the task's own words: it changes when the task asks something else. Never shown in a notice. */
  reason: string;
}

/** What a tool does to an account: `read` looks; the others change something and are asked about, one call at a time. */
export type AssistantToolClass = "read" | "reversible" | "communicates" | "destructive";
export type AssistantWriteClass = Exclude<AssistantToolClass, "read">;

/** The person's setting for each kind of change. `always` is only ever for `reversible`, and only after a first yes. */
export type AssistantWritePolicy = Record<AssistantWriteClass, "off" | "ask" | "always">;

/** What the last test of a connected account found. */
export interface AssistantConnectorTest {
  at: number;
  ok: boolean;
  message: string;
  /** The tools the assistant is given, with our words for each. */
  offered: Array<{ name: string; text: string; class: AssistantToolClass }>;
  /** How many other tools the server has that are not offered. */
  hidden: number;
  /** Tools on our list that the server did not list. */
  missing: string[];
}

export type AssistantConnectorCategory = "google" | "code_cloud" | "infrastructure";

export interface AssistantQuickAuthHint {
  available: boolean;
  source: "gh_cli" | "wrangler_cli" | "gcloud_cli" | "ssh_config" | "google_shared" | "gce_impersonation";
  label: string;
  detail: string;
}

export interface AssistantSshHostEntry {
  id: string;
  alias: string;
  host: string;
  port: number;
  user?: string;
  identityFile?: string;
  jumpHost?: string;
  defaultPath?: string;
  source: "manual" | "ssh_config";
  enabled: boolean;
  addedAt: number;
  lastCheckedAt?: number;
  lastOk?: boolean;
  lastMessage?: string;
}

export interface AssistantDiscoveredSshHost {
  alias: string;
  host: string;
  port: number;
  user?: string;
  identityFile?: string;
  jumpHost?: string;
  configPath: string;
}

export interface AssistantSshSetupView {
  sshAvailable: boolean;
  publicKey: string | null;
  keyPath: string;
  hosts: AssistantSshHostEntry[];
  discovered: AssistantDiscoveredSshHost[];
}

export interface AssistantDeviceOAuthStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  intervalSeconds: number;
  expiresAt: number;
}

export interface AssistantCompanionAssistPlan {
  connectorId: string;
  connectorName: string;
  targetUrl: string;
  title: string;
  prompt: string;
}

export interface AssistantConnectorOAuthView {
  scopes: readonly string[];
  helpUrl: string;
  recipe: string;
  clientConfigured: boolean;
  clientFromEnv: boolean;
  pending: boolean;
  canRevoke: boolean;
  supportsDeviceFlow?: boolean;
  sharedGroup?: "google" | null;
}

/** A connected account (or one that can be): never the token, nor anything made from it. */
export interface AssistantConnectorView {
  id: string;
  name: string;
  category?: AssistantConnectorCategory;
  oauthGroup?: "google" | null;
  summary: string;
  connected: boolean;
  /** `read`: the assistant may look things up in it. `off`: it may not, and stays connected. */
  mode: "off" | "read";
  connectedAt: number | null;
  authMethod?: "token" | "oauth" | null;
  oauth?: AssistantConnectorOAuthView | null;
  quickAuth?: AssistantQuickAuthHint | null;
  token: { label: string; helpUrl: string; recipe: string };
  /** Removing a connection does not revoke the token at the provider: this says where that is done. */
  revoke: { url: string; text: string };
  /** Said before connecting when the provider cannot limit the token. */
  caution: string | null;
  /** The person's setting for each kind of change: all off until they switch one on. */
  policy: AssistantWritePolicy;
  /** The tools that change something, with our words for each: what the settings switch on. */
  writeTools: Array<{ name: string; class: AssistantWriteClass; text: string }>;
  test: AssistantConnectorTest | null;
}

export interface AssistantConnectorsView {
  connectors: AssistantConnectorView[];
  /** Where the tokens are kept, in words. */
  storage: string;
}

/** A change that waits for the person: made from the call itself, never from what the model said about it. */
export interface AssistantWriteCard {
  id: string;
  taskId: string | null;
  connector: string;
  connectorName: string;
  tool: string;
  class: AssistantWriteClass;
  /** What the tool does, in Ancilla's words. */
  what: string;
  /** What it is about ("owner/repo #12"), when the tool says. */
  target: string | null;
  /** Every argument, whole. */
  fields: Array<{ name: string; value: string }>;
  /** What code noticed that the person should look at before saying yes. */
  flags: Array<{ code: string; text: string }>;
  /** The hash of the arguments that an approval is bound to. */
  hash: string;
  at: number;
  expiresAt: number;
  /** Whether "always" may be answered. */
  offerAlways: boolean;
  /** Nobody was there when it was asked for: it waits for the person, with no task holding it. */
  proposal: boolean;
}

/** One line of what the connectors did. */
export interface AssistantConnectorActivity {
  at: number;
  kind: "call" | "connect" | "test" | "mode" | "policy" | "disconnect" | "write";
  connector: string;
  task?: string | null;
  tool?: string;
  args?: string;
  /** A change (`write`): which step, and the hash of its arguments. */
  phase?: "held" | "approved" | "refused" | "expired" | "proposed" | "executed";
  hash?: string;
  ok: boolean;
  size?: number;
  ms?: number;
  note?: string;
}

/** How the voice is set up; a key is never part of it. */
export type VoiceBrainSetting =
  /** Follows the provider, account, and model configured on the Assistant profile. */
  | { kind: "assistant" }
  /** Through Muse; `model` is the Muse model that answers, or null for Muse's own choice. */
  | { kind: "muse"; model: string | null; accountId?: string | null }
  /** Through any configured CLI provider or saved API endpoint from `Settings -> Providers`. */
  | { kind: "provider"; providerId: ProviderId; accountId: string | null; model: string | null }
  | { kind: "openai"; baseUrl: string; model: string; local: boolean; label: string | null; apiKeyEnv: string | null }
  | { kind: "anthropic"; baseUrl: string; model: string; local: boolean; label: string | null; apiKeyEnv: string | null }
  | { kind: "google"; baseUrl: string; model: string; local: boolean; label: string | null; apiKeyEnv: string | null }
  | { kind: "none" };

export type VoiceSpeechSetting =
  | { kind: "local" }
  | { kind: "http"; baseUrl: string; sttModel: string; ttsModel: string; local: boolean; apiKeyEnv: string | null };

export interface VoiceSettingsView {
  mode: "hands-free" | "push-to-talk";
  voice: string | null;
  speed: number;
  refine: boolean;
  ttsSteps: number;
  brain: VoiceBrainSetting;
  speech: VoiceSpeechSetting;
  proactive: boolean;
  /** Pilot: speaking over the assistant pauses its voice at once and what is said decides whether it stops (off by default). */
  interruptPilot: boolean;
  keepDays: number | null;
  runtimeDir: string | null;
  modelsDir: string | null;
  defaultProject: string | null;
  /** A key is set for the model in `brain`. */
  hasKey: boolean;
  /** A key is set (or shared with `brain`) for the HTTP speech server in `speech`. */
  hasSpeechKey: boolean;
}

export interface VoiceStatusView {
  /** Everything a call cannot go without is installed. */
  available: boolean;
  pack: { runtime: boolean; vad: boolean; streaming: boolean; refine: boolean; tts: boolean; ready: boolean; missing: string[] };
  layout: { runtimeDir: string | null; modelsDir: string };
  engines: { loaded: boolean; asr: string | null; tts: string | null; sampleRate: number | null };
  call: { active: boolean; id: string | null; conversation: string | null; since: number | null };
  settings: VoiceSettingsView;
  brain: { label: string; local: boolean; problem: string | null };
  voices: { id: string; name: string; lang: string }[];
  latency: { turns: number; firstAudio: { n: number; p50: number | null; p95: number | null }; endpoint: { n: number; p50: number | null; p95: number | null } };
}

export interface VoiceConversationView {
  id: string;
  title: string;
  project: string | null;
  startedAt: number;
  updatedAt: number;
  turns: number;
}

export type AssistantTaskStatus = "queued" | "running" | "waiting" | "paused" | "blocked" | "completed" | "unverified" | "failed" | "cancelled";
export type AssistantStepStatus = "pending" | "running" | "done" | "failed" | "skipped" | "cancelled" | "unknown";
export type AssistantVerifier =
  | { type: "file_exists"; path: string }
  | { type: "file_contains"; path: string; text: string }
  | { type: "command"; command: string; args?: string[]; expectExit?: number }
  | { type: "manual" };

export interface AssistantStepView {
  id: string;
  worker?: { label: string; modelId: string | null } | null;
  ord: number;
  title: string;
  prompt: string | null;
  effect: "read" | "write";
  verifier: AssistantVerifier | null;
  status: AssistantStepStatus;
  evidence: string;
  verified: boolean;
  attempts: number;
}

export interface AssistantAttemptView {
  id: string;
  stepId: string;
  number: number;
  fence: number;
  turnId: string | null;
  startedAt: number;
  endedAt: number | null;
  outcome: "running" | "succeeded" | "failed" | "cancelled" | "stale" | "unknown" | "timeout";
  detail: string;
}

export interface AssistantTaskView {
  id: string;
  title: string;
  goal: string;
  status: AssistantTaskStatus;
  reason: string;
  origin: "user" | "suggestion" | "schedule" | "voice" | "browse" | "connector";
  cwd: string;
  sessionId: string | null;
  allowWrites: boolean;
  maxTurns: number;
  maxMinutes: number;
  turnsUsed: number;
  retryAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  result: string;
  createdAt: number;
  updatedAt: number;
  progress: { done: number; total: number };
}

export interface AssistantTaskDetailView {
  task: AssistantTaskView;
  steps: AssistantStepView[];
  attempts: AssistantAttemptView[];
  events: { id: number; at: number; kind: string; detail: string }[];
}

export interface AssistantScheduleView {
  id: string;
  title: string;
  goal: string;
  cwd: string;
  kind: "interval" | "daily" | "once";
  everyMinutes: number | null;
  atMinute: number | null;
  tz: string;
  endAt: number | null;
  maxRuns: number | null;
  runs: number;
  enabled: boolean;
  note: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
}

export interface AssistantSuggestionView {
  id: string;
  kind: "due-commitment" | "stale-memory" | "goal-idle" | "task-needs-you";
  title: string;
  why: string;
  action: { type: "task"; goal: string; project: string | null } | { type: "confirm-memory"; memoryId: string } | { type: "open-task"; taskId: string };
  autonomous: boolean;
}

export interface AssistantPreviewView {
  text: string;
  tokens: number;
  wouldAdd: boolean;
  noEvidence: boolean;
  omitted: string[];
  memories: { id: string; text: string; kind: MemoryKind; score: number; why: string[]; stale: boolean }[];
}

/** Meaning search: finding notes by what they mean, with an embedding model the user names. A key is never sent here, only whether it is set. */
export interface AssistantEmbeddingsView {
  configured: boolean;
  baseUrl: string;
  model: string;
  queryPrefix: string;
  apiKeyEnv: string | null;
  keyPresent: boolean;
  minCosine: number;
  standoutCosine: number | null;
  standoutLead: number;
  most: number;
  indexed: number;
  pending: number;
  skipped: number;
  paused: boolean;
  error: string | null;
}

export type AssistantEmbeddingTestView = { ok: true; dimensions: number; ms: number } | { ok: false; error: string };

export interface AssistantActivityView {
  id: number;
  at: number;
  itemId: string | null;
  action: string;
  actor: string;
  detail: string;
}

/** What the server says after memory or a task changed: a save is announced only after it was written. */
export interface AssistantEventView {
  type: "assistant";
  reason: "memory" | "profile" | "goal" | "task";
  epoch: number;
  saved?: { id: string; kind: MemoryKind; text: string; status: MemoryStatus; replaced: number }[];
  forgotten?: number;
  question?: { about: string; options: { id: string; text: string }[]; pendingId?: string };
  declined?: { reason: string }[];
  taskId?: string;
}

// --- Desktop mode: the Sentinel (watches the PC with no model in the loop) and its standing order ---

export type DesktopSeverity = "minor" | "warn" | "critical";
export type DesktopFindingKind =
  | "wifi-blip"
  | "wifi-drop"
  | "wifi-stuck"
  | "wifi-flapping"
  | "wifi-weak-signal"
  | "wifi-down"
  | "wifi-cannot-connect"
  | "order-down"
  | "order-recovered"
  | "order-attention"
  | "away-summary";

export interface DesktopFindingView {
  id: string;
  key: string;
  kind: DesktopFindingKind;
  severity: DesktopSeverity;
  title: string;
  detail: string;
  at: number;
  updatedAt: number;
  resolvedAt: number | null;
  count: number;
}

export interface DesktopSettingsView {
  watch: boolean;
  act: boolean;
  dryRun: boolean;
}

/** What `GET /desktop/settings` answers: the saved settings, and whether this machine can be watched. Asking it starts nothing. */
export interface DesktopSettingsReply {
  settings: DesktopSettingsView;
  supported: boolean;
}

export interface DesktopOrderLimitsView {
  stuckMs: number;
  backoffMs: number[];
  steadyMs: number;
  notifyAfterMs: number;
  renotifyMs: number;
  upstreamAfterMs: number;
  upstreamEveryMs: number;
}

/** What the standing order may do: the networks it keeps connected, an optional backup network, and when it acts. Hashed into the pin the approval is for. */
export interface DesktopManifestView {
  id: string;
  profiles: string[];
  fallback: string | null;
  triggers: string[];
  endpoints: string[];
  limits: DesktopOrderLimitsView;
}

export interface DesktopOrderView {
  manifest: DesktopManifestView | null;
  pin: string | null;
  approved: boolean;
  approvedAt: number | null;
  /** The card's text, in plain words, built by the server from the manifest. */
  summary: string[];
  keeper: {
    /** Act is on, the order is approved and the Sentinel is watching: the order may act by itself. */
    armed: boolean;
    dryRun: boolean;
    episode: { since: number; trigger: string; attempts: number; actions: number; notices: number; cycles: number } | null;
    recoveries: number;
    internetDownSince: number | null;
  };
}

export interface DesktopPresenceView {
  state: "unknown" | "here" | "away";
  since: number | null;
  reason: "locked" | "idle" | "sleep" | null;
  locked: boolean | null;
  idleMs: number | null;
}

export interface DesktopStatusView {
  supported: boolean;
  settings: DesktopSettingsView;
  watching: boolean;
  collector: { state: "off" | "starting" | "running" | "failed" | "unsupported"; lastError: string | null };
  wifi: { state: "unknown" | "connected" | "connecting" | "disconnected"; profile: string; ssid: string; since: number | null };
  open: DesktopFindingView[];
  order: DesktopOrderView;
  presence: DesktopPresenceView;
}

/** The networks the order can be told to keep: the one this PC is connected to now, and the ones its Wi-Fi log mentions. */
export interface DesktopProfilesView {
  connected: string | null;
  known: { name: string; lastSeen: number }[];
}

export interface DesktopDigestView {
  since: number;
  total: number;
  blips: number;
  drops: number;
  stuck: number;
  flapping: number;
  weakSignal: number;
  down: number;
  cannotConnect: number;
  orderNotices: number;
}

/** The Sentinel says something changed: a finding was written or ended, a setting, the order or the person's presence changed. */
export interface DesktopEventView {
  type: "desktop";
  reason: "finding" | "settings" | "status" | "order" | "presence";
  id?: string;
}

export interface ServerHelloEvent {
  type: "hello";
  version: string;
  instanceId?: string;
  replayGap?: boolean;
}

export interface ServerMspEvent {
  type: "msp";
  sessionId: string;
  method: string;
  params: Record<string, unknown>;
  at: number;
}

export interface ServerSessionStatusEvent {
  type: "session-status";
  sessionId: string;
  live: LiveView | null;
}

export interface ServerSessionsChangedEvent {
  type: "sessions-changed";
}

export interface ServerShellRunEvent {
  type: "shell-run";
  sessionId: string;
  run: ShellRun;
}

export interface ServerResearchRunEvent {
  type: "research-run";
  sessionId: string;
  run: ResearchRunView;
}

export type OrchestratorExecutorMode = "workspace-write" | "read-only" | "pure-inference" | "visual";
export type OrchestratorStrategy =
  | "adaptive"
  | "emergent-convergence"
  | "repair-aware"
  | "parallel-consensus"
  | "pipeline-verify"
  | "fast-delegate";
export type OrchestratorExecutionRegime = "auto" | "direct-single" | "peer-handoff" | "coordinated-team";
export type OrchestratorRecoveryPolicy = "off" | "restart" | "local-repair" | "adaptive";
export type OrchestratorHedgePolicy = "off" | "static-anticipatory" | "proactive-canary" | "adaptive-voi";
export type OrchestratorVerificationPolicy = "auto" | "strict" | "off";
export type OrchestratorWorkspaceAccess = "read-only" | "workspace-write" | "full";
export type OrchestratorLocality = "local" | "cloud" | "tailnet";

export interface OrchestratorAgentProfileView {
  family: string;
  modelLineage?: string;
  tier: "frontier" | "balanced" | "fast" | "specialist" | "visual";
  domains: string[];
  contextWindowTokens: number | null;
  supportsTools: boolean;
  isConversational: boolean;
  supportsReasoning: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  hasVision: boolean;
  visualCapabilities: ("image-generation" | "image-editing" | "image-upscaling")[];
  canOrchestrate: boolean;
  orchestratorWarning: string | null;
  estimatedVramMiB: number | null;
  residentGpus: number[];
  residentState?: "ready" | "starting" | "unloading" | "cold" | null;
  effectiveContextLength?: number | null;
  activeRequests?: number | null;
  queueDepth?: number | null;
  idleEvictableVramMiB?: number | null;
  isLocalWeight: boolean;
  isMoe: boolean;
  parallelSlots?: number | null;
  strengths: string[];
  constraints: string[];
  optimalPromptingStyle: string;
  defaultRole: string;
  defaultExecutionMode: OrchestratorExecutorMode;
}

export interface OrchestratorCatalogEntry {
  refKey: string;
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  modelId: string;
  canonicalId: string | null;
  displayLabel: string;
  description: string | null;
  locality: OrchestratorLocality;
  available: boolean;
  unavailableReason: string | null;
  isCanonicalDuplicate: boolean;
  aliasFor: string | null;
  profile: OrchestratorAgentProfileView;
}

export interface OrchestratorHardwareGpu {
  index: number;
  name: string;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
  utilizationPct?: number;
  temperatureC?: number;
  powerDrawW?: number;
}

export interface OrchestratorHardwareHost {
  hostId: string;
  hostname: string;
  accountId?: string | null;
  locality: OrchestratorLocality;
  gpuCount: number;
  totalGpuVramMiB: number;
  gpus: OrchestratorHardwareGpu[];
  sampledAt?: number;
  telemetryAgeMs?: number;
  circuitState?: "closed" | "open" | "half-open";
  circuitOpen?: boolean;
  online?: boolean;
  rttMs?: number;
  models?: string[];
}

export interface OrchestratorHardwareInfo {
  gpuCount: number;
  totalGpuVramMiB: number;
  gpus: OrchestratorHardwareGpu[];
  hosts?: OrchestratorHardwareHost[];
  sampledAt?: number;
  telemetryAgeMs?: number;
}

export interface OrchestratorAgentSelection {
  agentKey?: string;
  providerId: ProviderId;
  accountId: string | null;
  modelId: string;
  role?: string | null;
  executionMode?: OrchestratorExecutorMode | null;
  reasoningEffort?: ReasoningEffort | null;
}

export interface OrchestratorPreset {
  id: string;
  name: string;
  tagline: string;
  strategy: OrchestratorStrategy;
  verificationPolicy: OrchestratorVerificationPolicy;
  orchestrator: OrchestratorAgentSelection;
  executors: OrchestratorAgentSelection[];
  tags: string[];
}

export interface OrchestratorCatalogSnapshot {
  models: OrchestratorCatalogEntry[];
  presets: OrchestratorPreset[];
  hardware: OrchestratorHardwareInfo;
  updatedAt: number;
}

export interface OrchestratorConfigView {
  orchestrator: OrchestratorAgentSelection;
  executors: OrchestratorAgentSelection[];
  strategy: OrchestratorStrategy;
  verificationPolicy: OrchestratorVerificationPolicy;
  workspaceAccess: OrchestratorWorkspaceAccess;
  maxWaves: number;
  maxParallel: number;
  executorTimeoutMs: number;
  orchestratorTimeoutMs: number;
  executionRegime?: OrchestratorExecutionRegime;
  recoveryPolicy?: OrchestratorRecoveryPolicy;
  hedgePolicy?: OrchestratorHedgePolicy;
  restartBlastRadiusThreshold?: number;
}

export interface OrchestratorCompiledLeadView {
  refKey: string;
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  modelId: string;
  canonicalId: string | null;
  displayLabel: string;
  locality: OrchestratorLocality;
  reasoningEffort: ReasoningEffort | null;
  profile: OrchestratorAgentProfileView;
}

export interface OrchestratorCompiledExecutorView {
  agentKey: string;
  callsign: string;
  refKey: string;
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  modelId: string;
  canonicalId: string | null;
  displayLabel: string;
  locality: OrchestratorLocality;
  role: string;
  executionMode: OrchestratorExecutorMode;
  reasoningEffort: ReasoningEffort | null;
  profile: OrchestratorAgentProfileView;
  gpuGroupKey: string | null;
  canRunInParallelWithLead: boolean;
  verifierCandidates: string[];
}

export interface OrchestratorSynergyView {
  id: string;
  kind: string;
  title: string;
  summary: string;
  agents: string[];
  directive: string;
}

export interface OrchestratorGpuCohostPackView {
  packId: string;
  groupIds: string[];
  groupKeys: string[];
  estimatedVramMiB: number;
}

export interface OrchestratorTeamBlueprint {
  version: 1;
  topologyId: string;
  topologyName: string;
  topologySummary: string;
  orchestrator: OrchestratorCompiledLeadView;
  executors: OrchestratorCompiledExecutorView[];
  families: string[];
  distinctFamilyCount: number;
  synergies: OrchestratorSynergyView[];
  warnings: string[];
  gpuSchedule: {
    totalGpuVramMiB: number;
    gpuCount: number;
    cohostGroups: Array<{
      groupId: string;
      canonicalModelId: string;
      agentKeys: string[];
      estimatedVramMiB: number;
      canCohostWithAll: boolean;
      maxGroupParallel?: number;
      serializationReason?: string | null;
      cohostGroupId?: string | null;
    }>;
    cohostPacks?: OrchestratorGpuCohostPackView[];
    localBatchingActive: boolean;
    estimatedPeakLocalVramMiB: number;
  };
  capabilities: {
    hasTools: boolean;
    hasVision: boolean;
    hasVisualGen: boolean;
    hasDomainSpecialists: boolean;
    hasCrossFamilyVerification: boolean;
    maxContextTokens: number | null;
  };
  compiledSystemBriefing: string;
}

export type OrchestratorRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted";

export type OrchestratorRunPhase =
  | "initializing"
  | "planning"
  | "probing"
  | "executing"
  | "verifying"
  | "refining"
  | "repairing"
  | "debating"
  | "synthesizing"
  | "done";

export interface OrchestratorChangeEventInput {
  eventId?: string;
  kind: "evidence" | "assumption" | "requirement" | "permission";
  premiseId: string;
  action: "update" | "invalidate" | "revoke" | "add";
  summary: string;
  newDigest?: string;
  correlationGroup?: string;
  correlationScope?: "premise-only" | "group";
  newWorkspaceAccess?: OrchestratorWorkspaceAccess;
  affectedFiles?: string[];
}

export interface OrchestratorResilienceView {
  stateEpoch: number;
  activeRegime: "direct-single" | "peer-handoff" | "coordinated-team";
  regimeRationale: string;
  effectiveWorkspaceAccess: OrchestratorWorkspaceAccess;
  premises: Array<{
    id: string;
    kind: "evidence" | "assumption" | "requirement" | "permission";
    label: string;
    version: number;
    epoch: number;
    status: "valid" | "invalidated" | "superseded" | "revoked";
    correlationGroup: string;
  }>;
  changeEvents: Array<{
    eventId: string;
    kind: "evidence" | "assumption" | "requirement" | "permission";
    premiseId: string;
    action: "update" | "invalidate" | "revoke" | "add";
    summary: string;
    timestamp: string;
  }>;
  recoveryDecisions: Array<{
    epoch: number;
    action: string;
    blastRadius: number;
    affectedArtifactIds: string[];
    preservedArtifactIds: string[];
    rationale: string;
    timestamp: string;
  }>;
  costBreakdown: {
    primaryTokens: number;
    preparationTokens: number;
    canaryTokens: number;
    repairTokens: number;
    verificationTokens: number;
    coordinationTokens: number;
    restartTokens: number;
    wastedStaleTokens: number;
    totalTokens: number;
    abortedStaleCalls: number;
    duplicateCallsBlocked: number;
    staleCommitsBlocked: number;
    lateCommitsAdmitted: number;
    survivedViaAltCount: number;
    earlyCutoffCount: number;
    implicitDepsCaught: number;
  };
  validUnderLatestState: boolean;
  staleIssues: string[];
  hedgeDriftSuspended: boolean;
}

export interface OrchestratorMissionItemView {
  id: string;
  label: string;
  checkableCriterion?: string;
  status: "pending" | "in-progress" | "verified" | "blocked";
  evidenceArtifactIds?: string[];
}

export interface OrchestratorHypothesisView {
  id: string;
  statement: string;
  status: "proposed" | "corroborated" | "contested" | "falsified";
  supportingArtifacts?: string[];
  challengingArtifacts?: string[];
}

export interface OrchestratorConvergenceView {
  score: number;
  verificationCoverage: number;
  agreementScore: number;
  diversityScore: number;
  certaintyScore: number | null;
  marginalGain: number;
  missionCoverage: number;
  unresolvedContradictions: number;
  openUncertainties: number;
  status: "diverging" | "exploring" | "refining" | "converging" | "converged";
  recommendation:
    | "continue-exploring"
    | "verify-needed"
    | "refine-contradictions"
    | "debate-divergence"
    | "repair-invalidated"
    | "ready-to-synthesize";
  rationale: string;
}

export type OrchestratorDispatchStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled";

export interface OrchestratorCertaintyView {
  tokenCount: number;
  meanLogprob: number;
  perplexity: number;
  meanEntropyNats: number;
  meanMargin: number;
  lowConfidenceTokens: number;
  lowConfidenceRatio: number;
  shouldVerify: boolean;
  reasons: string[];
}

export type OrchestratorWorkspaceTxnMode = "git-worktree" | "nongit-shadow" | "degraded-in-place";

export type OrchestratorHarborStatus = "passed" | "failed" | "tampered" | "skipped" | "error";

export type OrchestratorIsolationTier = "tier-a" | "tier-b" | "tier-c";

export interface OrchestratorHarborSummaryView {
  id: string;
  stage: "E_strict" | "E_candidate";
  status: OrchestratorHarborStatus;
  isolationTier: OrchestratorIsolationTier;
  exitCode: number | null;
  executedTests: number | null;
  passedTests: number | null;
  baselineTests: number | null;
  tamperedPaths: string[];
  hostEscapeDetected: boolean;
  durationMs: number;
  command: string[];
  outputExcerpt?: string;
  digest: string;
}

export interface OrchestratorBudgetLedgerView {
  maxTotalTokens: number | null;
  maxCostUsd: number | null;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  estimatedCostUsd: number;
  exceeded: boolean;
  exceededReason: string | null;
}

export interface EvidenceSourceRef {
  sourceId: string;
  kind: "file" | "tool" | "harbor" | "citation" | "data-token" | "reasoning";
  locator: string;
  snippet: string;
  verifiedByTool: boolean;
}

export interface AtomicClaim {
  claimId: string;
  artifactId: string;
  agentKey: string;
  canonicalModelId?: string | null;
  correlationGroup: string;
  statement: string;
  polarity: "assert" | "caveat" | "refute";
  confidence: "high" | "medium" | "low" | null;
  evidenceSourceIds: string[];
  isUnshared: boolean;
  weight?: number;
}

export interface UnsharedEvidenceItem {
  evidenceId: string;
  artifactId: string;
  agentKey: string;
  callsign: string;
  summary: string;
  sourceLocators: string[];
  corroborationStatus: "unverified" | "verified" | "contested" | "falsified";
}

export interface FaultLineRecord {
  faultLineId: string;
  topic: string;
  claimIds: string[];
  opposingArtifactIds: string[];
  opposingFamilies: string[];
  severity: "high" | "medium" | "low";
  status: "open" | "arbitrating" | "resolved";
  resolutionSummary?: string | null;
}

export interface ClaimClusterSummary {
  clusterId: string;
  canonicalStatement: string;
  supportingArtifactIds: string[];
  challengingArtifactIds: string[];
  supportingFamilies: string[];
  effectiveSupport: number;
  pooledConfidence: number;
  status: "corroborated" | "unshared-grounded" | "contested" | "falsified";
}

export interface ClaimPoolSummary {
  clusters: ClaimClusterSummary[];
  unsharedEvidence: UnsharedEvidenceItem[];
  faultLines: FaultLineRecord[];
  effectiveIndependentFamilies: number;
}

export interface SynthesisCoherenceReport {
  passed: boolean;
  fragmentationRiskScore: number;
  unsharedEvidenceRecall: number;
  unresolvedFaultLinesCount: number;
  /** Checkable criteria that nobody has confirmed. */
  openCriteriaCount?: number;
  detectedIssues: string[];
  repaired: boolean;
}

export interface OrchestratorArtifactView {
  artifactId: string;
  wave: number;
  dispatchId: string;
  agentKey: string;
  callsign: string;
  modelId: string;
  displayLabel: string;
  providerId: ProviderId;
  role: string;
  mode: OrchestratorExecutorMode;
  taskTitle: string;
  summary: string;
  content: string;
  keyFindings: string[];
  claims?: string[];
  atomicClaims?: AtomicClaim[];
  unsharedEvidence?: string[];
  evidenceSources?: EvidenceSourceRef[];
  extractionMethod?: "json-block" | "headings" | "prose-fallback";
  filesModified: string[];
  filesRead?: string[];
  mediaMarkdown: string[];
  uncertainties: string[];
  confidence: "high" | "medium" | "low" | null;
  certainty?: OrchestratorCertaintyView | null;
  /** The program that computed this answer; `content` is what it returned. */
  program?: string;
  /** Checks of its own that the program reported as failed. */
  programNotes?: string[];
  verdict: "verified" | "issues-found" | "contradicted" | null;
  verifiedArtifactId: string | null;
  perspective?: string | null;
  salvagedPartial?: boolean;
  epoch?: number;
  validityState?: string;
  harbor?: OrchestratorHarborSummaryView | null;
  taintTags?: string[];
  isolationTier?: OrchestratorIsolationTier;
  hostEscapeDetected?: boolean;
  verdictParseFallback?: boolean;
  verdictParseAmbiguous?: boolean;
  createdAt: string;
}

export interface OrchestratorDispatchView {
  /** The agent does the whole request by itself, and nobody planned its part. */
  independent?: boolean;
  dispatchId: string;
  wave: number;
  agentKey: string;
  callsign: string;
  modelId: string;
  displayLabel: string;
  providerId: ProviderId;
  accountId: string | null;
  role: string;
  mode: OrchestratorExecutorMode;
  taskTitle: string;
  instructions: string;
  dependsOnArtifacts: string[];
  /** Dispatches of the same wave that this one waits for, to build on what they make. */
  dependsOnDispatchIds?: string[];
  verifyArtifactId: string | null;
  expectedOutput: string | null;
  perspective?: string | null;
  abortedStale?: boolean;
  duplicateRejected?: boolean;
  staleRejected?: boolean;
  lateAdmitted?: boolean;
  retried?: boolean;
  worktreeSlot?: string | null;
  warmTurnIndex?: number;
  isolationTier?: OrchestratorIsolationTier;
  requiresVisionInputs?: boolean;
  hostId?: string;
  gpuIds?: number[];
  placementReason?: string;
  decisionOverheadMs?: number;
  status: OrchestratorDispatchStatus;
  activity: string | null;
  preview: string | null;
  toolCalls: number;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; totalTokens: number } | null;
  artifactId: string | null;
  error: string | null;
}

export interface OrchestratorWaveView {
  wave: number;
  kind: "dispatch" | "verify" | "refine" | "debate" | "hedge" | "canary" | "repair" | "restart";
  goal: string;
  orchestratorThought: string;
  startedAt: string;
  endedAt: string | null;
  dispatches: OrchestratorDispatchView[];
}

export interface OrchestratorRunView {
  runId: string;
  sessionId: string;
  status: OrchestratorRunStatus;
  phase: OrchestratorRunPhase;
  prompt: string;
  wave: number;
  maxWaves: number;
  blueprint: OrchestratorTeamBlueprint;
  config: OrchestratorConfigView;
  waves: OrchestratorWaveView[];
  blackboard: OrchestratorArtifactView[];
  synergiesTriggered: string[];
  convergence?: OrchestratorConvergenceView | null;
  resilience?: OrchestratorResilienceView | null;
  txnMode?: OrchestratorWorkspaceTxnMode | null;
  harborSummary?: OrchestratorHarborSummaryView | null;
  budgetLedger?: OrchestratorBudgetLedgerView | null;
  missionChecklist?: OrchestratorMissionItemView[];
  hypotheses?: OrchestratorHypothesisView[];
  claimPool?: ClaimPoolSummary | null;
  synthesisCoherence?: SynthesisCoherenceReport | null;
  /** Callsign of the member whose words the final answer is, in place of the Lead's. */
  finalAnswerAuthor?: string;
  /** How an independent team came to one result: several reached it, one agent settled it, or a model wrote it. */
  settledBy?: "agreement" | "agent" | "writer";
  /** How many agents reached the same result separately, when that settled the answer. */
  agreeingAgents?: number;
  /** The wave in which every agent made a version of the project, and the artifact applied to it, if one was yet. */
  versions?: { wave: number; appliedArtifactId: string | null };
  synthesis: string | null;
  synthesisPath: string | null;
  failure: string | null;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; totalTokens: number };
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface ServerOrchestratorRunEvent {
  type: "orchestrator-run";
  sessionId: string;
  run: OrchestratorRunView;
}

export interface ServerPlanUsageEvent {
  type: "plan-usage";
  usage: PlanUsage;
  accountId: string | null;
}

export interface ServerProviderUsageEvent {
  type: "provider-usage";
  providerId: ProviderId;
  accountId: string | null;
  usage: PlanUsage;
}

export interface ServerLoginCompletedEvent {
  type: "login-completed";
  providerId: ProviderId;
  accountId: string | null;
}

export interface ServerHostEvent {
  type: "host";
  key: string;
  providerId?: ProviderId;
  providerName?: string;
  state: string;
  message: string;
}

export interface ServerProvidersChangedEvent {
  readonly type: "providers-changed";
}

export interface ServerLocalRuntimeChangedEvent {
  readonly type: "local-runtime-changed";
  readonly status?: unknown;
  /** False when no model came or went: one began to answer, or is done. */
  readonly fleetInvalidated?: boolean;
}

export interface ServerConnectionEvent {
  type: "connection";
  state: "open" | "lost";
  reason?: "unauthorized";
}

export interface ServerAppControlEvent {
  type: "app-control";
  control: {
    kind:
      | "open_project"
      | "open_thread"
      | "open_settings"
      | "open_usage"
      | "open_browser"
      | "open_orchestrator_studio"
      | "set_orchestrator_mode"
      | "open_assistant_tab"
      | "toggle_sidebar"
      | "toggle_inspector"
      | "notify";
    projectId?: string | null;
    projectCwd?: string | null;
    sessionId?: string | null;
    tab?: string | null;
    enabled?: boolean;
    message?: string | null;
  };
}

export interface ServerSettingsChangedEvent {
  type: "settings-changed";
}

export type MachineControlTier = "os" | "cdp" | "ax" | "hid";
export type MachineCoordSpace = "norm1000" | "frame" | "global" | "display";

export interface MachineRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MachinePoint {
  x: number;
  y: number;
}

export interface MachineWindowSummary {
  id: string;
  title: string;
  appName: string;
  pid?: number;
  startTime?: number;
  bounds?: MachineRect;
}

export interface MachineAxElementSummary {
  ref: number;
  role: string;
  name: string;
  bounds?: MachineRect;
}

export interface MachineProcessBind {
  pid: number;
  startTime: number;
  windowId?: string;
  appName?: string;
}

export interface HeldInputEntry {
  kind: "mouse" | "key";
  input: string;
  dragOrigin?: MachinePoint;
}

export interface MachineHeldState {
  buttons: Array<"left" | "right" | "middle">;
  keys: string[];
  dragOrigin: MachinePoint | null;
  lastPointerGlobal: MachinePoint | null;
}

export interface EmergencyStopState {
  halted: boolean;
  haltedAt: number | null;
  reason: string | null;
  triggeredBy: string | null;
  triggerCount: number;
  lastResetAt: number | null;
  lastReleasedInputs: HeldInputEntry[];
}

export type SafetyEventType =
  | "emergency_triggered"
  | "emergency_reset"
  | "esc_first"
  | "esc_double"
  | "release_all"
  | "monitor_degraded"
  | "lease_acquired"
  | "lease_rejected"
  | "binding_broken"
  | "loop_warn"
  | "loop_stuck"
  | "safety_blocked"
  | "safety_confirm";

export interface SafetyEventRecord {
  id: number;
  type: SafetyEventType;
  timestampMs: number;
  reason?: string;
  detail?: Record<string, unknown>;
}

export interface ActiveLeaseInfo {
  leaseId: string;
  mode: "write";
  callerType: "assistant" | "thread" | "mcp";
  callerId: string;
  sessionId?: string;
  action?: string;
  acquiredAtMs: number;
  targetBind?: MachineProcessBind;
}

export interface MachineBackendCapabilities {
  ax: boolean;
  hid: boolean;
  screenCapture: boolean;
  clipboard: boolean;
  windowManage: boolean;
  multiDisplay: boolean;
  displayServer?: "x11" | "wayland" | "quartz" | "win32" | "mock";
  degradedReasons?: string[];
}

export interface MachineActionTimings {
  gateMs?: number;
  leaseMs?: number;
  dispatchMs?: number;
  settleMs?: number;
  captureMs?: number;
  totalMs?: number;
  startedAtMs?: number;
  endedAtMs?: number;
  [key: string]: number | undefined;
}

export interface MachineActionReceipt {
  action: string;
  tier: MachineControlTier;
  elapsedMs: number;
  activeWindow?: MachineWindowSummary;
  focusedElement?: MachineAxElementSummary;
  changedRect?: MachineRect;
  targetBound?: MachineProcessBind;
  timings?: MachineActionTimings | Record<string, number>;
}

export interface MachineStatusView {
  ok: boolean;
  backend: string;
  capabilities: MachineBackendCapabilities;
  emergencyStopped: boolean;
  emergencyState: EmergencyStopState;
  heldInputs: HeldInputEntry[];
  heldState?: MachineHeldState;
  activeLease: ActiveLeaseInfo | null;
  boundTarget?: MachineProcessBind | null;
  recentSafetyEvents: SafetyEventRecord[];
  cachedDisplayFrames?: number;
  cachedAxTables?: number;
  disposed?: boolean;
  receipt?: MachineActionReceipt;
}

export interface MachineEmergencyStopResult {
  ok: true;
  haltedAt: number;
  reason: string;
  releasedInputs: HeldInputEntry[];
  emergencyStopped: true;
}

export interface MachineEmergencyStopResetResult {
  ok: true;
  resetAt: number;
  emergencyStopped: false;
}

export interface MachineSafetyCheckInput {
  tool?: string;
  action: string;
  tier?: MachineControlTier;
  args?: Record<string, unknown>;
  label?: string;
  dialogText?: string;
  focusedKnown?: boolean;
  heldKeys?: readonly string[];
}

export interface MachineSafetyCheckResult {
  ok: boolean;
  verdict: "allow" | "confirm" | "deny";
  decision: "allow" | "confirm" | "block";
  blocked: boolean;
  requiresConfirmation: boolean;
  flagged: boolean;
  homoglyphDetected: boolean;
  fastPath: boolean;
  forcePrompt: boolean;
  layer: 0 | 1 | 2 | 3 | 4;
  riskLevel: "low" | "medium" | "high" | "critical";
  riskScore: number;
  reason: string;
  approvalHash?: string;
  matchedRule?: string;
}

export interface PendingAuthorizationView {
  id: string;
  kind: "launch" | "muse-approval" | "task-proposal" | "browser-site" | "browser-action";
  title: string;
  detail: string;
  allowLabel: string;
  denyLabel: string;
  createdAt: number;
  createdTurn: number;
  inFlightMuse?: boolean;
}

export interface MachineTurnImage {
  mimeType: "image/png" | "image/jpeg" | string;
  base64?: string;
  url?: string;
  width?: number;
  height?: number;
  displayId?: string;
  base64Bytes?: number;
}

export interface MachineTurnToolResult {
  tool: string;
  ok: boolean;
  text?: string;
  data?: Record<string, unknown>;
  receipt?: MachineActionReceipt;
  error?: { code: string; message: string; retryable?: boolean };
  images?: MachineTurnImage[];
}

export interface ConnectedTurnRequest {
  text: string;
  source?: "text" | "voice";
  project?: string | null;
  activeSessionId?: string | null;
  createIfMissing?: boolean;
  clientTurnId?: string;
  deviceId?: string;
  title?: string;
}

export interface ConnectedTurnResult {
  ok: true;
  conversationId: string;
  turn: number;
  userUtterance: { id: number; turn: number; text: string; serverSeq: number } | null;
  assistantUtterance: { id: number; turn: number; text: string; serverSeq: number } | null;
  serverSeq: number;
  toolsRan: string[];
  pendingApprovals: PendingAuthorizationView[];
  deduplicated: boolean;
  toolResults?: MachineTurnToolResult[];
  images?: MachineTurnImage[];
}

export interface CompanionApprovalDecideResult {
  ok: boolean;
  message: string;
  pending: PendingAuthorizationView[];
}

export interface VoiceUtteranceView {
  id: number;
  turn: number;
  role: "user" | "assistant";
  source: "voice" | "text" | "event" | string;
  text: string;
  heard: string | null;
  interrupted: boolean;
  at: number;
}

export interface ServerMachineEmergencyStopEvent {
  type: "machine-emergency-stop";
  halted: boolean;
  emergencyStopped: boolean;
  state: EmergencyStopState;
  event: SafetyEventRecord;
  at: number;
}

export interface ServerMachineSafetyEvent {
  type: "machine-safety-event";
  event: SafetyEventRecord;
  at: number;
}

export interface ServerCompanionApprovalEvent {
  type: "companion-approval";
  current: PendingAuthorizationView | null;
  pending: PendingAuthorizationView[];
}

export interface ServerCompanionTurnEvent {
  type: "companion-turn";
  conversationId: string;
  turn: number;
  role: "user" | "assistant";
  serverSeq: number;
  source: "voice" | "text" | string;
}

export type AncillaEvent =
  | AssistantEventView
  | DesktopEventView
  | ServerHelloEvent
  | ServerMspEvent
  | ServerSessionStatusEvent
  | ServerSessionsChangedEvent
  | ServerShellRunEvent
  | ServerResearchRunEvent
  | ServerOrchestratorRunEvent
  | ServerAppControlEvent
  | ServerSettingsChangedEvent
  | ServerPlanUsageEvent
  | ServerProviderUsageEvent
  | ServerLoginCompletedEvent
  | ServerHostEvent
  | ServerProvidersChangedEvent
  | ServerLocalRuntimeChangedEvent
  | ServerConnectionEvent
  | ServerMachineEmergencyStopEvent
  | ServerMachineSafetyEvent
  | ServerCompanionApprovalEvent
  | ServerCompanionTurnEvent;
