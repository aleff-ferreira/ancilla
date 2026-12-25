import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { access, mkdir, mkdtemp, open, readFile, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir, hostname as osHostname, tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { extname, join, normalize, posix, resolve, sep, win32 } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";

import {
  AncillaMspHost,
  AncillaStore,
  HostStartTimeoutError,
  SessionManager,
  isApprovalMode,
  isGoalAction,
  isIfBusy,
  isReasoningEffort,
  isReasoningEffortOrNull,
  isStoreBusy,
  isSubagentAction,
  isWorkflowChildAction,
  parseSubscriptionUsage,
  nativeReleaseInfo,
  parseRuntimePreference,
  planHostCommand,
  refreshNativeMuse,
  type MuseRuntime,
  type NativeMuse,
  type RuntimePreference,
  planMuseCli,
  planServe,
  probeEnvironment,
  resolveMuseInDistro,
  defaultExec,
  FALLBACK_DISTRO,
  toWslPath,
  toWindowsPath,
  ProjectFolderError,
  resolveResearchConfig,
  runResearch,
  type ApprovalMode,
  type AttachmentRecord,
  type CommandConnection,
  type ExecFn,
  type ExecResult,
  type ResearchConfig,
  type ResearchRunRecord,
  type ResearchRunState,
  type ResearchRunView,
  type Project,
  type ServeTarget,
  type HostPosture,
  type ReasoningEffort,
  type SessionRecord,
  type SessionSkill,
  type SubscriptionUsage,
  type TurnImage,
  BUILTIN_PROVIDER_IDS,
  PROVIDER_CATALOG,
  StdioJsonRpcPeer,
  UnsupportedCapabilityError,
  capabilitiesForProvider,
  createCliAgentHost,
  descriptorForProvider,
  isProviderId,
  normalizeProviderId as normalizeProviderIdValue,
  parseCodexRateLimits,
  planProviderCli,
  planProviderServe,
  probeAllBuiltinProviders,
  probeProviderBinary,
  type ApiProviderKind,
  type BuiltinProviderId,
  type ExecutorMode,
  type ProviderAccountRecord,
  type ProviderBinaryProbe,
  type ProviderCapabilities,
  type ProviderId,
  type SessionExecutionPolicy,
  DEFAULT_ORCHESTRATOR_LIMITS,
  ZERO_USAGE,
  compileTeamBlueprint,
  normalizeOrchestratorConfig,
  type OrchestratorAgentSelection,
  type OrchestratorCatalogSnapshot,
  type OrchestratorChangeEvent,
  type OrchestratorConfig,
  type OrchestratorPremise,
  type OrchestratorPremiseKind,
  type OrchestratorRunRecord,
  type OrchestratorRunView,
  type OrchestratorTaskProfile,
  type OrchestratorWorkspaceAccess,
} from "@ancilla/daemon";

import {
  MultiProviderOrchestratorRunner,
  NodeWorkspaceTxnManager,
  OrchestratorJobManager,
  buildOrchestratorCatalog,
  directEndpointFromAccount,
  type OrchestratorThreadContext,
  type ProviderSummaryEntry,
} from "./orchestrator/index.js";

import { ApiAgentHost, extractKnownModelMeta } from "./providers/apiAgentHost.js";
import { evaluateCertaintyGate } from "./providers/localHarness.js";
import { extractLoginFailureMessage, parseProviderLoginOutput } from "./providers/loginParser.js";
import { managedCliRootForDataDir, ProviderCliInstaller } from "./providers/cliInstaller.js";
import {
  META_MUSE_CODE_MODEL_IDS,
  buildAuthenticatedMuseFallbackCatalog,
  isMuse1415OrNewer,
  readCachedMuseCatalog,
  readCachedMuseCatalogSync,
} from "./providers/museCatalog.js";
import { ProfileIsolator, detectAmbientKeyOverrides, isLegacyGeminiBinaryPath } from "./providers/profiles.js";
import { OpenAiCompatibleProvider, AnthropicProvider, GoogleGenAiProvider } from "./voice/brain.js";
import { crossSiteApiRequest, isLoopbackBind, normalizeHost, parseAllowHosts, safeDecode, safeEqual, trustedHost, trustedHostSet } from "./admission.js";
import { HotspotStartupPreference, managePrivateWifi } from "./companion/privateWifi.js";
import { attachmentHeaders, normalizeMediaType } from "./attachments.js";
import { FileError, listFolder, readProjectFile, resolveInRoot, searchProjectFiles, serveProjectFile, writeProjectFile } from "./files.js";
import { DEFAULT_HOST_WAITS, HOST_START_TIMEOUT_ENV, closeInBackground, resolveHostStartTimeoutMs, settledWithin, type HostWaits } from "./hostBounds.js";
/** The database Ancilla keeps in its data dir. */
export const DB_FILE = "ancilla.db";
import { BOOT_BUDGET_MS, OWNER_POLL_MS, claimOwnerLock, defaultOwnerLockDeps, type OwnerLock, type OwnerLockDeps } from "./ownerLock.js";
import { PathError, createDirectory, discoverCloudRoots, listDirectory, resolveUserPath, type PathContext } from "./paths.js";
import {
  CloudFolderError,
  listConnectedGitHubRepos,
  listGoogleDriveFolders,
  parseDriveFolderInput,
  readCloudFolderMeta,
  sanitizeDriveSegment,
  syncGoogleDriveFolderToDisk,
} from "./cloudFolders.js";
import { SHELL_TIMEOUT_MS, runCapture, stopPendingCaptures, type PendingCaptures } from "./runCapture.js";
import { wslSpawnEnv } from "./runtimeConfig.js";
import { SseBroadcaster } from "./sse.js";
import { buildThreadTitlePrompt, deriveTitle, parseExecTitle, sanitizeThreadTitle } from "./threadTitles.js";
import { replayUsageAt, turnStartTimes } from "./usageTime.js";
import { dayBucketer, usageWindow } from "./usageWindow.js";
import { WSL_HOME_RETRY_MS, WSL_HOME_TIMEOUT_MS, WSL_READ_TIMEOUT_MS, WslHomes, isDistroName, linuxAuthPath, localAuthPath, withinMs } from "./wslLogin.js";
import { ATTACHMENT_DIR, RESEARCH_DIR, assertWritableFile, entryState, ownedDir, ownedProjectDir, writeAttachment, type AttachmentWriter } from "./workspaceWrite.js";
import {
  BOOT_SWEEP_RETRY_MS,
  MAX_RESEARCH_QUESTION_CHARS,
  MIN_RESEARCH_STARTUP_ENV_MS,
  MuseExecModelClient,
  MuseModelClient,
  MuseSessionModelClient,
  MuseSessionWorkerRunner,
  ResearchJobManager,
  approvalSubjectOf,
  gaveUpOnTimeout,
  museExecArgs,
  planApproval,
  researchStartupAllowanceMs,
  startupEnvMs,
  uuidv7,
  type MuseExecPlan,
  type ResearchEngine,
  type ResearchThread,
  type SessionNotificationHandler,
  type TurnSession,
  type WorkerSessionHandle,
  type WorkerUpdate,
} from "./research/index.js";
import { exportFileName, exportFormatOfName, isExportFormat, questionSlug, renderReport, serveExportFile } from "./research/export/index.js";
import { handleAssistant, isAssistantPath, type AssistantReply } from "./assistant/routes.js";
import type { SessionApprovalView } from "./assistant/companionSync.js";
import { AuthorizationHub, LaunchManager, type PlannedSpawn } from "./assistant/launcher.js";
import { awaitsApproval, parseTaskSpec } from "./assistant/tasks.js";
import { discoverLanIpv4, MdnsAdvertiser } from "./companion/discovery.js";
import {
  collectLocalHardware,
  discoverProvidersSnapshot,
  discoverTailnetFleet,
  extractModelMetadataFromOpenAiPayload,
  isLocalOrPrivateNetworkUrl,
  type FleetExecFn,
  type FleetSnapshot,
  type MeshResidentInstance,
} from "./companion/fleet.js";
import {
  BoundedFleetPoller,
  extractOriginFromApiBaseUrl,
  HostCircuitBreakerRegistry,
  type RegisteredMeshPeerTarget,
} from "./companion/fleetPoller.js";
import { ServerPlacementCoordinator } from "./orchestrator/placement.js";
import {
  buildMeshModelCatalog,
  handleMeshRequest,
  isMeshPath,
  MeshCache,
  readMeshBackendConfig,
  TailscaleIdentityVerifier,
} from "./companion/mesh.js";
import {
  handleCompanion,
  isCompanionPath,
  sanitizeLocalRuntimeStatusForDevice,
  type CompanionAuthContext,
  type CompanionConnectivityView,
  type CompanionOrchestratorRunSummary,
  type CompanionProviderSummary,
  type CompanionProvidersSummaryResponse,
} from "./companion/routes.js";
import { CompanionDeviceStore } from "./companion/store.js";
import { CompanionTlsStore } from "./companion/tls.js";
import { CompanionTunnelAdapter, type TunnelMode } from "./companion/tunnel.js";
import { LocalRuntimeManager } from "./runtime/manager.js";
import { handleLocalRuntimeRoute, isLocalRuntimePath } from "./runtime/routes.js";
import { handleVoice, isVoicePath } from "./voice/routes.js";
import {
  TerminalSessionManager,
  resolveProjectFuzzy,
  searchProjectsFuzzy,
  type AncillaAppControlBridge,
  type AppUiControlEvent,
  type BrowserAutomationBridge,
} from "./voice/computer-tools.js";
import {
  formatThreadDetail,
  formatThreadListLine,
  resolveThreadReference,
  type HarnessMessage,
  type HarnessOrchestratorRunSummary,
  type HarnessReader,
  type HarnessThread,
  type HarnessThreadDetail,
  type HarnessToolCallSnapshot,
  type HarnessUsage,
} from "./voice/harness.js";
import type { UiContextUpdate } from "./voice/host.js";
import type { MuseBrainHost } from "./voice/muse-brain.js";
import { VoiceService } from "./voice/service.js";
import { voiceWorkers } from "./voice/worker-routing.js";
import type { WorkspaceProjectRef, WorkspaceVoiceDeps } from "./voice/workspace-tools.js";
import { handleBrowser, isBrowserPath } from "./browser/routes.js";
import { BrowserError, BrowserService } from "./browser/service.js";
import { VoiceSocketServer, VOICE_SOCKET_PATH } from "./voice/ws.js";
import { BrowserSocketServer, BROWSER_SOCKET_PATH } from "./browser/ws.js";
import { BrowserWatchServer, BROWSER_WATCH_PATH } from "./browser/watch.js";
import { BrowseRunner } from "./browser/runner.js";
import { BrowseAgent } from "./browser/agent.js";
import { BrowseSites, hostKind, isRestrictedAssistantUrl, originOf } from "./browser/sites.js";
import { ServiceSurface, type SurfaceGate } from "./browser/surface.js";
import {
  createMcpMachineContext,
  createNodeFsDelegate,
  executeMachineTool,
  getMachineToolDefinitions,
  MachineControlService,
  mapSessionPolicyToMachinePolicy,
  resolveMachineToolAlias,
  toMcpCallResult,
  toMcpToolDefinitions,
  type CreateMachineBackendOptions,
  type MachineBackend,
  type MachineBackendKind,
  type MachineSafetyGate,
  type SafetyCheckInput,
} from "./machine/index.js";
import { AuditLog } from "./connectors/audit.js";
import { ConnectorAgent } from "./connectors/agent.js";
import { makeOpener } from "./connectors/connection.js";
import { ConnectorRegistry } from "./connectors/registry.js";
import { handleConnectors, isConnectorPath } from "./connectors/routes.js";
import { ConnectorRunner } from "./connectors/runner.js";
import { FileSecretStore } from "./connectors/secrets.js";
import { createEncryptedBackup, listLocalBackups } from "./cloud/backup.js";
import { isDeviceTokenPathAllowed, isWorkspacePathAllowed, normalizeWorkspaceRoots, validateCloudStartup } from "./cloud/policy.js";
import { CloudSyncManager } from "./cloud/syncManager.js";
import { PowerShellCollector } from "./sentinel/collector.js";
import { SentinelHost } from "./sentinel/host.js";
import { isSentinelPath } from "./sentinel/routes.js";
import { SentinelService } from "./sentinel/service.js";
import { runBrainReadStep, runBrainWriteStep } from "./assistant/brain-step.js";
import type { DagAdapterHandlers } from "./assistant/dag.js";
import { AmbiguousStartError, type ExecutiveHost, type FallbackReadRunner, type FallbackWriteRunner } from "./assistant/executive.js";
import { validateVerifyCommandSpec } from "./assistant/planner.js";
import { ASSISTANT_DB_FILE, AssistantService } from "./assistant/service.js";
import { runVerifyExec } from "./assistant/tasks.js";
import {
  createProfileManager,
  createProfilesManager,
  parseLoginOutput,
  ProfileError,
  type Profile,
  type ProfileManager,
  type ProfileRecord,
} from "./profiles/index.js";
import { LinuxMuseInstaller } from "./linuxMuseInstaller.js";
import {
  loginIdentity,
  MuseSubscriptionReader,
  subscriptionIdentity,
  type MuseUsageCliRequest,
  type MuseUsageCliResult,
  type PlanAccountUsage,
  type SubscriptionReading,
} from "./subscriptionQuota.js";
import { ensureMuseStorage, inspectMuseStorage, repairMuseStorage, type MuseStorageDiagnosis, type MuseStorageOptions } from "./museStorage.js";

export const ANCILLA_VERSION = "1.2.1";

/** Information describing why and how a host process exited. */
export interface HostExit {
  code: number | null;
  signal: string | null;
  reason?: "connection-ended";
}

/** Operational stats recording incoming notification activity per session. */
export interface SessionNotifyStats {
  lastAt: number;
  count: number;
  byMethod: Record<string, number>;
}

const NOTIFY_STATS_LIMIT = 200 as const;

/** Subprocess handle interface for communicating with a running host. */
export interface HostHandle {
  start(targetVersion: string): Promise<unknown>;
  connection: CommandConnection;
  close(): Promise<unknown>;
  onExit?(listener: (exitInfo: HostExit) => void): void;
  forgetSession?(sessionId: string): void;
  forgetSessionAsync?(sessionId: string): Promise<void>;
  readonly recentStderr?: string;
  readonly capabilities?: ProviderCapabilities;
}

export type HostFactory = (target: ServeTarget) => HostHandle;

export type ProviderHostFactory = (spec: {
  providerId: ProviderId;
  accountId: string | null;
  cwd: string;
  target: ServeTarget;
}) => HostHandle | null | undefined;

export type OpenTarget = "files" | "editor";
export type Opener = (targetPath: string, targetType: OpenTarget) => Promise<void>;

/** Process interface for interactive sign-in child processes. */
export interface LoginChild {
  stdin?: Writable | null;
  stdout: Readable;
  stderr: Readable;
  on(event: "close" | "error", listener: (arg: unknown) => void): void;
  kill(): void;
}

export type LoginSpawn = (cmd: string, args: string[], options: { env: Record<string, string> }) => LoginChild;

function formatGoogleAuthError(errMsg: string, hasCustomBinaryPath: boolean): string {
  if (/no longer supported for Gemini Code Assist/i.test(errMsg)) {
    return hasCustomBinaryPath
      ? "This legacy Gemini CLI binary is no longer supported for individual Google accounts. Clear the custom binary path in Settings -> Providers to switch to Google Antigravity (agy), or set GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_PROJECT_ID for Google Cloud Enterprise accounts."
      : "Legacy Gemini CLI is no longer supported for individual Google accounts. Ancilla now uses Google Antigravity (agy) for personal, AI Pro, and AI Ultra accounts, or set GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_PROJECT_ID for Google Cloud Enterprise accounts.";
  }
  return errMsg;
}

function appendAntigravityGeminiDirArg(args: string[], geminiDir: string | null): string[] {
  if (!geminiDir) return args;
  if (
    args.some(
      (a) =>
        a === "--gemini-dir" ||
        a === "--gemini_dir" ||
        a.startsWith("--gemini-dir=") ||
        a.startsWith("--gemini_dir="),
    )
  ) {
    return args;
  }
  return [...args, "--gemini-dir", geminiDir];
}

function safeWslPath(hostPath: string): string {
  try {
    return toWslPath(hostPath);
  } catch {
    return hostPath;
  }
}

const defaultLoginSpawn: LoginSpawn = (cmd, args, opts) => {
  const effectiveEnv = Object.keys(opts.env).length > 0 ? opts.env : process.env;
  return spawn(cmd, args, {
    cwd: homedir(),
    env: effectiveEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }) as unknown as LoginChild;
};

export type ShellRunner = (
  cmd: string,
  args: string[],
) => Promise<{ output: string; exitCode: number | null; truncated: boolean }>;

export interface ServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  staticDir?: string | null;
  token?: string | null;
  allowOrigins?: string[];
  allowHosts?: string[];
  platform?: string;
  distro?: string;
  musePath?: string | null;
  profiles?: ProfileManager;
  runtime?: RuntimePreference;
  syncSessionNames?: boolean;
  wslEnv?: Record<string, string>;
  findNativeMuse?: () => NativeMuse | null;
  hostFactory?: HostFactory;
  providerHostFactory?: ProviderHostFactory;
  opener?: Opener;
  home?: string;
  autoSettleDays?: number | null;
  exec?: ExecFn;
  shellRunner?: ShellRunner;
  loginSpawn?: LoginSpawn;
  linuxInstaller?: LinuxMuseInstaller;
  providerCliInstaller?: ProviderCliInstaller;
  subscriptionReader?: MuseSubscriptionReader;
  wslQuota?: {
    localPath?: (distro: string, linuxPath: string) => string | null | Promise<string | null>;
    homeTimeoutMs?: number;
    readTimeoutMs?: number;
    retryMs?: number;
  };
  researchEngine?: ResearchEngine;
  researchMaxWorkers?: number;
  researchStartupMs?: number;
  attachmentWriter?: AttachmentWriter;
  sseMaxBacklogBytes?: number;
  sseStallMs?: number;
  hostStartTimeoutMs?: number;
  hostWaits?: HostWaits;
  bootSweepRetryMs?: readonly number[];
  dataDirLock?: boolean;
  ownerLock?: Partial<OwnerLockDeps>;
  bootBudgetMs?: number;
  masterKey?: Buffer | Uint8Array | null;
  hmacSessionCookies?: boolean;
  publicHealth?: boolean;
  residentMode?: boolean;
  tokenFile?: string | null;
  connectorFetch?: typeof fetch;
  connectorOpener?: import("./connectors/connection.js").Opener;
  companionTls?: boolean;
  companionTlsHost?: string;
  companionTlsPort?: number;
  remoteUrl?: string | null;
  tunnel?: TunnelMode;
  mdns?: boolean;
  cloudMode?: boolean;
  requireMasterKey?: boolean;
  allowNonLoopbackCloud?: boolean;
  workspaceRoots?: string[];
  backupDir?: string;
  localRuntime?: LocalRuntimeManager | null;
  disableHostRegistry?: boolean;
  readCodexQuota?: (accountId: string | null) => Promise<SubscriptionUsage | null>;
  machineControl?: MachineControlService;
  machineBackend?: MachineBackend | MachineBackendKind;
  machineBackendOptions?: Omit<CreateMachineBackendOptions, "kind">;
  machineEscapeMonitor?: boolean;
}

interface StartToken {
  handle: HostHandle | null;
  abandoned: boolean;
  closing: boolean;
}

interface ManagedHost {
  providerId: ProviderId;
  quotaCacheScope: string | null;
  quotaAccountGeneration: number;
  key: string;
  accountId: string | null;
  target: ServeTarget;
  handle: HostHandle;
  manager: SessionManager;
  serverVersion: string | null;
  museHome: string | null;
  startedAt: string;
}

export interface GoalBlock {
  objective: string;
  status: string;
  percentComplete: number;
  currentWork?: string;
  nextWork?: string;
}

interface LiveItemSummary {
  itemId: string;
  turnId: string | null;
  kind: string;
  status: string;
  tool?: string;
  commandText?: string;
  args?: string;
  text?: string;
  outputSnippet?: string;
  exitCode?: number | null;
  failureReason?: string;
  updatedAt: number;
}

interface LiveState {
  activeTurnId: string | null;
  turnStartedAt: string | null;
  turnHost: string | null;
  pendingApprovals: Set<string>;
  pendingApprovalDetails: Map<string, Record<string, unknown>>;
  pendingInputs: Set<string>;
  pendingInputDetails: Map<string, Record<string, unknown>>;
  lastTerminal: string | null;
  lastError: string | null;
  goal: GoalBlock | null;
  goalSeq: number;
  goalCursor: string | null;
  activityRevision: number;
  viewHealth: { status: string; reason: string | null } | null;
  readOnlyReason: string | null;
  provisional: Set<string>;
  liveItems: Map<string, LiveItemSummary>;
  completedToolCalls: number;
  failedToolCalls: number;
  lastEventAt: number;
}

const PROFILE_WSLENV: string[] = ["XDG_CONFIG_HOME/pu", "XDG_DATA_HOME/pu"];
const PROVISIONAL_LIMIT = 64 as const;

function cursorAfter(first: string | null, second: string | null): boolean {
  const matchFirst = first?.match(/^(v:.+):(\d+)$/);
  const matchSecond = second?.match(/^(v:.+):(\d+)$/);
  if (!matchFirst || !matchSecond || matchFirst[1] !== matchSecond[1]) {
    return false;
  }
  return BigInt(matchFirst[2]!) > BigInt(matchSecond[2]!);
}

const RENAME_DECODE_FAILURE = new RegExp("payload decode failed: missing field kind", "i");

export interface LiveView {
  activeTurnId: string | null;
  turnStartedAt: string | null;
  pendingApprovals: number;
  pendingInputs: number;
  lastTerminal: string | null;
  lastError: string | null;
  goal: GoalBlock | null;
  viewHealth?: { status: string; reason: string | null } | null;
}

function goalOf(val: unknown): GoalBlock | null | undefined {
  if (val === null || val === undefined) {
    return null as null;
  }
  const obj = asRecord(val);
  const taskObjective = obj ? str(obj["objective"]) : null;
  if (!obj || !taskObjective) {
    return undefined as undefined;
  }
  const ongoingWork = str(obj["currentWork"]);
  const upcomingWork = str(obj["nextWork"]);
  const goalResult: GoalBlock = {
    objective: taskObjective,
    status: str(obj["status"]) ?? "active",
    percentComplete: num(obj["percentComplete"]) ?? 0,
    ...(ongoingWork ? { currentWork: ongoingWork } : {}),
    ...(upcomingWork ? { nextWork: upcomingWork } : {}),
  };
  return goalResult;
}

const RESEARCH_ORIGIN_CACHE_LIMIT = 4096;
const RESEARCH_MISS_MS = 1_000;
const MAX_HISTORY_PAGES = 4 as const;
const HISTORY_PAGE_SIZE = 1000 as const;
const DISCOVER_LIMIT = 200 as const;
const DISCOVER_MAX_PAGES = 20 as const;
const MAX_ABANDONED_RESEARCH_STARTS = 2 as const;
const TITLE_BACKFILL_LIMIT = 30 as const;
const ENV_CACHE_MS = 30_000 as const;
const CLONE_TIMEOUT_MS = 600_000 as const;
const AUTO_SETTLE_SWEEP_MS = 60_000 as const;
const ASSISTANT_RETRY_MS = 30_000 as const;
const LOGIN_TIMEOUT_MS = 30_000 as const;
const LOGIN_COMPLETE_TIMEOUT_MS = 600_000 as const;

class HttpError extends Error {
  constructor(
    readonly status: number,
    errMessage: string,
  ) {
    super(errMessage);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Extracts a single request header value as string, ignoring array headers. */
function headerText(request: IncomingMessage, headerName: string): string | undefined {
  const headerVal = request.headers[headerName.toLowerCase()];
  return typeof headerVal === "string" ? headerVal : undefined;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function runningPromptTotal(src: Record<string, unknown> | null): number | null {
  const tokenUsage = asRecord(src?.["tokenUsage"]);
  const cumulative = asRecord(tokenUsage?.["cumulative"]);
  const count = cumulative?.["promptTokens"] ?? tokenUsage?.["promptTokens"];
  return num(count) ?? null;
}

function str(val: unknown): string | null {
  return typeof val === "string" && val.length > 0 ? val : null;
}

function sameSubscriptionUsage(
  first: SubscriptionUsage | null | undefined,
  second: SubscriptionUsage | null | undefined,
): boolean {
  if (!first || !second) {
    return false;
  }
  if (first.observedAtMs !== second.observedAtMs || first.tier !== second.tier) {
    return false;
  }
  const buckets = ["window", "weekly"] as const;
  for (const b of buckets) {
    const f = first[b];
    const s = second[b];
    if (
      f.usedPercent !== s.usedPercent ||
      f.resetsAtMs !== s.resetsAtMs ||
      f.windowDurationMins !== s.windowDurationMins
    ) {
      return false;
    }
  }
  return true;
}

const QUOTA_CLOCK_SKEW_MS = 5 * 60_000;
const QUOTA_RESTORED_AGE_MS = 30 * 60_000;

function num(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function firstString(obj: Record<string, unknown>, candidateKeys: string[]): string | null {
  for (const k of candidateKeys) {
    const candidate = str(obj[k]);
    if (candidate) {
      return candidate;
    }
  }
  return (null as null);
}

function isWindowsAbs(targetPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(targetPath);
}

function isWslAbs(targetPath: string): boolean {
  return targetPath.startsWith("/");
}

function nowIso(): string {
  const currentIso = new Date().toISOString();
  return currentIso;
}

function lastLines(sourceText: string): string {
  const lines = sourceText.trim().split(/\r?\n/);
  const nonBlank = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  return nonBlank.slice(-3).join(" ");
}

/** Executes a subprocess command with timeout and returns rejection on failure. */
function runProcess(
  executable: string,
  cmdArgs: string[],
  timeoutDurationMs: number,
  processEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const mergedEnv = processEnv ?? {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      WSLENV: [process.env["WSLENV"], "GIT_TERMINAL_PROMPT/u"].filter(Boolean).join(":"),
    };
    const proc = spawn(executable, cmdArgs, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: mergedEnv,
    });
    let collectedStderr = "";
    proc.stderr?.on("data", (dataChunk: Buffer) => {
      collectedStderr = (collectedStderr + dataChunk.toString()).slice(-4000);
    });
    const killTimer = setTimeout(() => {
      proc.kill();
      rejectPromise(new HttpError(504, "The clone took too long to complete."));
    }, timeoutDurationMs);

    proc.on("error", (spawnErr) => {
      clearTimeout(killTimer);
      rejectPromise(spawnErr);
    });

    proc.on("close", (exitStatus) => {
      clearTimeout(killTimer);
      if (exitStatus === 0) {
        resolvePromise();
      } else {
        const details = lastLines(collectedStderr);
        rejectPromise(
          new HttpError(
            502,
            details.length > 0
              ? `Git clone failed: ${details}`
              : `Git clone exited with status ${exitStatus ?? "unknown"}.`,
          ),
        );
      }
    });
  });
}

/** Converts an MSP timestamp string to standardized JavaScript ISO-8601 string. */
export function normalizeIso(timestampInput: unknown): string | undefined {
  if (typeof timestampInput !== "string") {
    return (undefined as undefined);
  }
  const parsedEpoch = Date.parse(timestampInput);
  return Number.isNaN(parsedEpoch) ? undefined : new Date(parsedEpoch).toISOString();
}

function normalizeCwd(rawPath: string): string {
  const trimmedPath = rawPath.trim();
  if (/^[A-Za-z]:[\\/]?$/.test(trimmedPath) || trimmedPath === "/") {
    return trimmedPath;
  }
  return trimmedPath.replace(/[\\/]+$/, "");
}

/** Sanitizes an attachment filename to ensure safe workspace writing on Windows and Linux. */
export function safeFileName(rawCandidate: string | null): string {
  const parts = (rawCandidate ?? "").split(/[\\/]/);
  const baseName = parts.pop() ?? "";
  const cleanedLeading = baseName.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "");
  const prefix = cleanedLeading.split(".", 1)[0] ?? "";
  const safeBase = WINDOWS_DEVICE_NAME.test(prefix) ? `_${cleanedLeading}` : cleanedLeading;
  const truncated = safeBase.slice(0, 80).replace(/[-.]+$/, "");
  return truncated.length > 0 ? truncated : "file";
}

const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export { deriveTitle };

function errorInfo(err: unknown): { status: number; message: string; kind: string | null } {
  if (err instanceof HttpError || err instanceof CloudFolderError) {
    return { status: err.status, message: err.message, kind: null };
  }
  const errorObj = err as { kind?: unknown; message?: unknown };
  const errKind = typeof errorObj?.kind === "string" ? errorObj.kind : null;
  const errMsg = err instanceof Error ? err.message : String(err);

  if (
    process.platform === "linux" &&
    /read surviving deletion authority|deletion registry authority is unavailable/i.test(errMsg)
  ) {
    return {
      status: 409,
      kind: "muse_storage_unavailable",
      message:
        "Muse could not safely open its saved-session registry. Open Settings \u2192 Linux setup to check the affected account\u2019s storage. Ancilla keeps your login and history intact; it will not reset the registry.",
    };
  }
  if (err instanceof PathError || err instanceof ProjectFolderError) {
    return { status: 400, message: errMsg, kind: null };
  }
  if (err instanceof UnsupportedCapabilityError || errKind === "unsupportedCapability") {
    return { status: 400, message: errMsg, kind: "unsupportedCapability" };
  }
  if (err instanceof FileError) {
    return { status: err.status, message: errMsg, kind: err.kind };
  }
  if (err instanceof SyntaxError) {
    const jsonSyntaxError = { status: 400, message: "Request body is not valid JSON.", kind: null };
    return jsonSyntaxError;
  }
  const notFoundKinds = new Set(["sessionNotFound", "notFound", "approvalNotFound", "userInputNotFound"]);
  if (errKind && notFoundKinds.has(errKind)) {
    return { status: 404, message: errMsg, kind: errKind };
  }
  if (errKind) {
    return { status: 409, message: errMsg, kind: errKind };
  }
  return { status: 500, message: errMsg, kind: null };
}

function stripSource(notificationParams: Record<string, unknown>): Record<string, unknown> {
  const resultParams = { ...notificationParams };
  delete resultParams["sourceRange"];
  return resultParams;
}

function stripEvent(eventData: unknown): { method: string; params: Record<string, unknown> } | null {
  const eventRecord = asRecord(eventData);
  const methodName = eventRecord ? str(eventRecord["method"]) : null;
  const rawParams = eventRecord ? asRecord(eventRecord["params"]) : null;
  if (!methodName || !rawParams) {
    return (null as null);
  }
  return { method: methodName, params: stripSource(rawParams) };
}

function asHistoryItem(val: unknown): Record<string, unknown> | null {
  const candidate = asRecord(val);
  return candidate && typeof candidate["itemId"] === "string" ? candidate : null;
}

/** Extracts and deduplicates history items from a `session/read` response payload. */
export function eventsFromHistory(payload: unknown): { method: string; params: Record<string, unknown> }[] {
  const payloadRecord = asRecord(payload);
  if (!payloadRecord) {
    return ([] as { method: string; params: Record<string, unknown> }[]);
  }
  const historyBlock = asRecord(payloadRecord["history"]) ?? payloadRecord;
  const inlineList = Array.isArray(historyBlock["items"]) ? historyBlock["items"] : [];
  const snapshotBlock = asRecord(historyBlock["snapshot"]);
  const snapshotState = asRecord(snapshotBlock?.["state"]);
  const snapshotItemList = Array.isArray(snapshotState?.["items"]) ? snapshotState["items"] : [];
  const bagMap = asRecord(snapshotState?.["items"]);
  const itemOrder = Array.isArray(snapshotState?.["order"])
    ? snapshotState["order"]
    : bagMap
      ? Object.keys(bagMap)
      : [];
  const orderedBagItems = bagMap ? itemOrder.map((key) => bagMap[String(key)]) : [];

  const combinedItems = [...inlineList, ...snapshotItemList, ...orderedBagItems]
    .map(asHistoryItem)
    .filter((item): item is Record<string, unknown> => item !== null);

  const seenIds = new Set<string>();
  const emittedEvents: { method: string; params: Record<string, unknown> }[] = [];

  for (const itemRecord of combinedItems) {
    const itemId = String(itemRecord["itemId"]);
    if (seenIds.has(itemId)) {
      continue;
    }
    seenIds.add(itemId);
    emittedEvents.push({
      method: "item/completed",
      params: { item: stripSource(itemRecord) },
    });
  }
  return emittedEvents;
}

/** Transforms an internal notification event into a client-safe wire event format. */
export function toWireEvent(
  methodName: string,
  eventParams: Record<string, unknown>,
  timestampMs?: number,
): { type: "msp"; sessionId: string; method: string; params: Record<string, unknown>; at: number } | null {
  const sessionBlock = asRecord(eventParams["session"]);
  const resolvedSessionId =
    str(eventParams["sessionId"]) ?? (sessionBlock ? str(sessionBlock["sessionId"]) : null);
  if (!resolvedSessionId) {
    return (null as null);
  }
  return {
    type: "msp",
    sessionId: resolvedSessionId,
    method: methodName,
    params: stripSource(eventParams),
    at: timestampMs ?? Date.now(),
  };
}

const CMD_UNSAFE: RegExp = /[&|<>^%!"\r\n]/;
const WIN_OPEN_FORBIDDEN: RegExp = /[\0\r\n"<>|]/;

function normalizeWindowsOpenPath(rawPath: string): string {
  let normalized = rawPath.trim();
  if (/^\\\\\?\\UNC\\/i.test(normalized)) {
    normalized = `\\\\${normalized.slice(8)}`;
  } else if (normalized.startsWith("\\\\?\\")) {
    normalized = normalized.slice(4);
  }
  normalized = win32.normalize(normalized);
  if (!/^[A-Za-z]:\\$/.test(normalized)) {
    normalized = normalized.replace(/\\+$/, "");
  }
  return normalized;
}

export function defaultOpener(currentPlatform: string): Opener {
  return async (filePath, targetKind) => {
    let shellCmd: string;
    let shellArgs: string[];
    let detached = true;
    let windowsHide = true;
    let spawnEnv: NodeJS.ProcessEnv | undefined;

    if (currentPlatform === "win32") {
      if (WIN_OPEN_FORBIDDEN.test(filePath)) {
        throw new HttpError(400, "That folder path contains characters Ancilla will not pass to the shell.");
      }
      const winPath = normalizeWindowsOpenPath(filePath);
      if (targetKind === "editor") {
        if (CMD_UNSAFE.test(winPath)) {
          shellCmd = "powershell.exe";
          shellArgs = [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "& code $env:ANCILLA_OPEN_PATH",
          ];
          spawnEnv = { ...process.env, ANCILLA_OPEN_PATH: winPath };
        } else {
          shellCmd = "cmd.exe";
          shellArgs = ["/d", "/c", "code", winPath];
        }
      } else {
        const targetStat = await stat(winPath).catch(() => null);
        const isFile = Boolean(targetStat?.isFile());
        if (winPath.includes(",")) {
          shellCmd = "powershell.exe";
          shellArgs = [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            isFile
              ? "Start-Process explorer.exe -ArgumentList ('/select,\"' + $env:ANCILLA_OPEN_PATH + '\"')"
              : "Invoke-Item -LiteralPath $env:ANCILLA_OPEN_PATH",
          ];
          spawnEnv = { ...process.env, ANCILLA_OPEN_PATH: winPath };
        } else {
          shellCmd = "explorer.exe";
          shellArgs = isFile ? [`/select,${winPath}`] : [winPath];
          detached = false;
          windowsHide = false;
        }
      }
    } else if (currentPlatform === "darwin") {
      shellCmd = targetKind === "editor" ? "code" : "open";
      shellArgs = [filePath];
    } else {
      shellCmd = targetKind === "editor" ? "code" : "xdg-open";
      shellArgs = [filePath];
    }

    await new Promise<void>((resolveOpen, rejectOpen) => {
      const childProc = spawn(shellCmd, shellArgs, {
        detached,
        stdio: "ignore",
        windowsHide,
        ...(spawnEnv ? { env: spawnEnv } : {}),
      });

      childProc.once("error", (spawnError) => {
        rejectOpen(
          new HttpError(
            500,
            targetKind === "editor"
              ? `Could not launch VS Code (${spawnError.message}). Make sure the \`code\` command is on your PATH.`
              : `Could not open the folder (${spawnError.message}).`,
          ),
        );
      });

      childProc.once("spawn", () => {
        childProc.unref();
        resolveOpen();
      });
    });
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

interface EnvView {
  platform: string;
  runtime: MuseRuntime;
  wslAvailable: boolean;
  defaultDistro: string | null;
  museFound: boolean;
  musePath: string | null;
  version: string;
  persistent: boolean;
}

export interface SkillView {
  id: string;
  name: string;
  displayName: string;
  description: string;
  shortDescription: string | null;
  scope: string;
  activation: string;
  argumentHint?: string | null;
}

/** Merges session-specific skill descriptors with workspace-level CLI skill listings. */
export function mergeSessionSkills(
  sessionSkills: readonly SessionSkill[],
  cliSkills: readonly SkillView[],
): SkillView[] {
  const index = new Map<string, SkillView>();
  for (const skill of cliSkills) {
    index.set(skill.id, skill);
    if (!index.has(skill.name)) {
      index.set(skill.name, skill);
    }
  }

  return sessionSkills.map((row) => {
    const matched = index.get(row.selector) ?? index.get(`plugin:${row.selector}`) ?? null;
    const skillView: SkillView = {
      id: matched?.id ?? row.selector,
      name: row.selector,
      displayName: row.displayName,
      description: row.description || matched?.description || "",
      shortDescription: matched?.shortDescription ?? null,
      scope: matched?.scope ?? row.source,
      activation: matched?.activation ?? "on",
      argumentHint: row.argumentHint,
    };
    return skillView;
  });
}

interface SkillListing {
  at: number;
  skills: SkillView[];
  paths: Map<string, string>;
  error: string | null;
}

/** Parses the JSON output produced by `muse skills list --json`. */
export function parseSkillList(
  jsonOutput: string,
): { skills: SkillView[]; paths: Map<string, string> } | null {
  let parsedJson: Record<string, unknown> | null;
  try {
    parsedJson = asRecord(JSON.parse(jsonOutput));
  } catch {
    return (null as null);
  }
  if (!parsedJson || !Array.isArray(parsedJson["skills"])) {
    return (null as null);
  }

  const resultSkills: SkillView[] = [];
  const filePaths = new Map<string, string>();

  for (const rawEntry of parsedJson["skills"]) {
    const entryObj = asRecord(rawEntry);
    const skillId = entryObj ? str(entryObj["id"]) : null;
    if (!entryObj || !skillId || str(entryObj["activation"]) === "off") {
      continue;
    }
    const skillName = str(entryObj["name"]) ?? skillId;
    resultSkills.push({
      id: skillId,
      name: skillName,
      displayName: str(entryObj["display_name"]) ?? skillName,
      description: str(entryObj["description"]) ?? "",
      shortDescription: str(entryObj["short_description"]),
      scope: str(entryObj["scope"]) ?? "unknown",
      activation: str(entryObj["activation"]) ?? "on",
    });

    const skillPath = str(entryObj["path"]);
    if (skillPath) {
      filePaths.set(skillId, skillPath);
    }
  }

  return { skills: resultSkills, paths: filePaths };
}

/** Strips YAML frontmatter blocks from a skill markdown document. */
export function stripFrontmatter(markdownText: string): string {
  return markdownText.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, "").trim();
}

const SKILL_CACHE_MS = 60_000 as const;
const BYTES_PER_MEBIBYTE = 1024 * 1024;
const OUTPUT_PAGE_BYTES = 1 * BYTES_PER_MEBIBYTE;
const MAX_ATTACHMENTS = 10 as const;
const MAX_ATTACHMENT_BYTES = 12 * BYTES_PER_MEBIBYTE;
const MAX_BODY_BYTES = 96 * BYTES_PER_MEBIBYTE;
const MIN_AUTH_BODY_BYTES = 4 * 1024;
const MAX_REFUSED_HOSTS_LOGGED = 5;
const MAX_HOST_NAME_LENGTH = 253;
const FRAME_HEADERS = {
  "content-security-policy": "frame-ancestors 'self'",
  "x-frame-options": "SAMEORIGIN",
} as const;
const PREPARED_REUSE_MS = 10 * 60_000;
const PREPARED_REUSE_MAX = 64;

interface PreparedAttachment {
  name: string;
  mediaType: string;
  kind: "image" | "file";
  width: number | null;
  height: number | null;
  bytes: Buffer;
}

export class AncillaServer {
  private readonly server: Server;
  private tlsServer: HttpsServer | null = null;
  private tlsBoundPort: number | null = null;
  private tlsStarting?: Promise<{ tlsPort?: number; certPinSha256?: string }>;
  private tlsCertPinSha256: string | null = null;
  private readonly dynamicTrustedHosts = new Set<string>();
  private readonly companionDevices = new CompanionDeviceStore();
  private readonly companionTlsStore: CompanionTlsStore;
  private readonly hotspotStartup: HotspotStartupPreference;
  private mdnsAdvertiser: MdnsAdvertiser | null = null;
  private readonly companionTunnel: CompanionTunnelAdapter;
  private readonly tailscaleIdentity: TailscaleIdentityVerifier;
  private readonly localRuntime: LocalRuntimeManager | null;
  private readonly meshCache = new MeshCache();
  private meshSyncTimer: NodeJS.Timeout | null = null;
  private fleetCache: { at: number; value: FleetSnapshot } | null = null;
  private inflightFleet: Promise<FleetSnapshot> | null = null;
  private inflightMeshSync: Promise<{ fleet: FleetSnapshot; syncedAccounts: string[] }> | null = null;
  private readonly hostCircuitBreakers = new HostCircuitBreakerRegistry();
  private fleetPoller: BoundedFleetPoller | null = null;
  private placementCoordinator: ServerPlacementCoordinator | null = null;
  private cloudSyncManager: CloudSyncManager | null = null;
  private readonly trustedHosts: ReadonlySet<string>;
  private readonly enforceHost: boolean;
  private readonly refusedHostsLogged = new Set<string>();
  private hostRefusals = 0;
  private lastRefusedHost: string | null = null;
  private store!: AncillaStore;
  private readonly profiles: ProfileManager;
  private readonly linuxInstaller: LinuxMuseInstaller;
  private readonly providerCliInstaller: ProviderCliInstaller;
  private readonly hosts = new Map<string, ManagedHost>();
  private readonly temporaryGeneralWorkspaces = new Set<string>();
  private readonly starting = new Map<string, Promise<ManagedHost>>();
  private readonly startTokens = new Map<string, StartToken>();
  private readonly hostStartTimeoutMs: number;
  private readonly hostWaits: Required<HostWaits>;
  private restartChain: Promise<void> = Promise.resolve();
  private readonly fingerprints = new Map<string, unknown>();
  private readonly sse: SseBroadcaster;
  private readonly researchOrigins = new Map<string, boolean>();
  private readonly researchMisses = new Map<string, number>();
  private readonly live = new Map<string, LiveState>();
  private readonly sessionHosts = new Map<string, string>();
  private readonly modelTrials = new Map<string, string>();
  private hostWork = 0;
  private readonly opener: Opener;
  private readonly titleQueue: string[] = [];
  private titleWorker: Promise<void> | null = null;
  private readonly titleUpgradePending = new Set<string>();
  private readonly titleUpgradeActive = new Set<string>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setInterval> | null = null;
  private envCache: { at: number; value: EnvView } | null = null;
  private readonly skillCache = new Map<string, SkillListing>();
  private planUsage: SubscriptionUsage | null = null;
  private defaultPlanUsage: SubscriptionUsage | null = null;
  private planUsageAccountId: string | null = null;
  private readonly quotaScopes = new Map<string | null, string | null>();
  private readonly directQuota = new Map<string | null, SubscriptionReading>();
  private readonly subscriptionReader: MuseSubscriptionReader;
  private readonly wslHomes: WslHomes;
  private readonly wslQuota: NonNullable<ServerOptions["wslQuota"]>;
  private readonly wslStuck = new Set<string>();
  private readonly pendingHostQuotas = new WeakMap<ManagedHost, Promise<SubscriptionUsage | null>>();
  private readonly usageSources = new Map<string | null, "meta" | "runtime" | "saved">();
  private readonly lastPlanNames = new Map<string | null, string>();
  private readonly clampedStamps = new Map<string | null, { from: number; to: number }>();
  private readonly removedQuotaAccounts = new Set<string>();
  private readonly quotaAccountGenerations = new Map<string, number>();
  private planUsageReadRevision = 0;
  private readonly planUsageByAccount = new Map<string, SubscriptionUsage>();
  private readonly effortApplied = new Map<string, ReasoningEffort | null>();
  private readonly approvalModeApplied = new Map<string, ApprovalMode>();
  private readonly researchControlSessions = new Set<string>();
  private readonly orchestratorControlSessions = new Set<string>();
  private orchestratorCatalogCache: { snapshot: OrchestratorCatalogSnapshot; at: number } | null = null;
  private readonly sseReplayMeta: { id: number; bytes: number }[] = [];
  private sseReplayBytes = 0;
  private lastHostError: string | null = null;
  private readonly notifyStats = new Map<string, SessionNotifyStats>();
  private protocolErrors = 0;
  private lastProtocolError: string | null = null;
  private forwardFailures = 0;
  private lastForwardFailure: string | null = null;
  private hostExits = 0;
  private lastHostExitAt: string | null = null;
  private researchInterruptedAtBoot = 0;
  private unroutedByMethod = new Map<string, number>();
  private runtimeKnown: MuseRuntime | null = null;
  private distroKnown: string | null = null;
  private readonly renameRefused = new Set<string>();
  private closed = false;
  private readonly shutdownSignal = new AbortController();
  private readonly ownerLock: OwnerLock;
  private readonly ownerDeps: OwnerLockDeps;
  private readonly bootStartedAt: number;
  private readonly bootBudgetMs: number;
  private readonly bootBudget = new AbortController();
  readonly instanceId = randomUUID();
  private storeClosed = false;
  private readonly pendingCaptures: PendingCaptures = new Set();
  private readonly options: Required<
    Omit<
      ServerOptions,
      | "staticDir"
      | "token"
      | "platform"
      | "distro"
      | "musePath"
      | "hostFactory"
      | "providerHostFactory"
      | "opener"
      | "exec"
      | "findNativeMuse"
      | "profiles"
      | "loginSpawn"
      | "linuxInstaller"
      | "providerCliInstaller"
      | "subscriptionReader"
      | "wslQuota"
      | "researchEngine"
      | "researchMaxWorkers"
      | "researchStartupMs"
      | "attachmentWriter"
      | "sseMaxBacklogBytes"
      | "sseStallMs"
      | "hostStartTimeoutMs"
      | "hostWaits"
      | "dataDirLock"
      | "ownerLock"
      | "bootBudgetMs"
      | "masterKey"
      | "hmacSessionCookies"
      | "publicHealth"
      | "residentMode"
      | "tokenFile"
      | "connectorFetch"
      | "connectorOpener"
      | "companionTls"
      | "companionTlsHost"
      | "companionTlsPort"
      | "remoteUrl"
      | "tunnel"
      | "mdns"
      | "cloudMode"
      | "requireMasterKey"
      | "allowNonLoopbackCloud"
      | "workspaceRoots"
      | "backupDir"
      | "localRuntime"
      | "disableHostRegistry"
      | "readCodexQuota"
      | "machineControl"
      | "machineBackend"
      | "machineBackendOptions"
      | "machineEscapeMonitor"
    >
  > &
    Pick<
      ServerOptions,
      | "staticDir"
      | "token"
      | "findNativeMuse"
      | "hmacSessionCookies"
      | "publicHealth"
      | "residentMode"
      | "tokenFile"
      | "connectorFetch"
      | "connectorOpener"
      | "companionTls"
      | "companionTlsHost"
      | "companionTlsPort"
      | "remoteUrl"
      | "tunnel"
      | "mdns"
      | "cloudMode"
      | "requireMasterKey"
      | "allowNonLoopbackCloud"
      | "backupDir"
    > & {
      platform: string;
      distro?: string;
      musePath?: string | null;
      hostFactory: HostFactory;
      exec: ExecFn;
      loginSpawn: LoginSpawn;
      workspaceRoots: string[];
    };
  private readonly loginChildren = new Map<string, LoginChild>();
  private readonly loginAttempts = new Map<
    string,
    {
      loginId: string;
      status: "preparing" | "waiting" | "interactive" | "done" | "error";
      message?: string;
      url?: string | null;
      code?: string | null;
      needsCodeInput?: boolean;
      canSwitchToCodeFlow?: boolean;
      terminalCommand?: string;
      abortPrepare?: AbortController;
      waiters?: (() => void)[];
    }
  >();
  private readonly loginStartGenerations = new Map<string, number>();
  private researchJobs!: ResearchJobManager;
  private orchestratorJobs!: OrchestratorJobManager;
  private assistant: AssistantService | null = null;
  private assistantUnavailable: string | null = null;
  private assistantFailedAt = 0;
  private assistantReady = false;
  private voiceService: VoiceService | null = null;
  private voiceSockets: VoiceSocketServer | null = null;
  private browserSockets: BrowserSocketServer | null = null;
  private browserWatchers: BrowserWatchServer | null = null;
  private browserService: BrowserService | null = null;
  private browseSites: BrowseSites | null = null;
  private browseRunner: BrowseRunner | null = null;
  private connectorState: { registry: ConnectorRegistry; audit: AuditLog } | null = null;
  private connectorRunner: ConnectorRunner | null = null;
  private sentinelHost: SentinelHost | null = null;
  private authorizationHub: AuthorizationHub | null = null;
  private launchManager: LaunchManager | null = null;
  private readonly terminalSessions = new TerminalSessionManager();
  private readonly machineBackendOption?: MachineBackend | MachineBackendKind;
  private readonly machineBackendOptions?: Omit<CreateMachineBackendOptions, "kind">;
  private readonly machineEscapeMonitorOption?: boolean;
  private machineControl: MachineControlService | null = null;
  private machineStopUnsub: (() => void) | null = null;
  private readonly researchEngine: ResearchEngine;
  private readonly researchMaxWorkers: number | undefined;
  private readonly researchStartupOverride: { option: number | undefined; env: string | undefined };
  private readonly abandonedStarts = new Map<string, number>();
  private readonly startWaiters = new Set<() => void>();
  private readonly attachmentWriter: AttachmentWriter;
  private readonly preparedFiles = new Map<string, { root: string; name: string; size: number; at: number }>();
  private readonly sessionListeners = new Map<string, Set<SessionNotificationHandler>>();
  private readonly providerHostFactory?: ProviderHostFactory;
  private readonly masterKey: Buffer | Uint8Array | null;
  private readonly sessionCookieSecret = randomBytes(32);
  private readonly assistantMcpToken = randomBytes(32).toString("hex");
  private sessionCookieEpoch = 1;
  private providerSecrets: FileSecretStore | null = null;
  private profileIsolator: ProfileIsolator | null = null;
  private providerProbeCache: { at: number; probes: Record<string, ProviderBinaryProbe> } | null = null;
  private readonly providerUsageByKey = new Map<string, SubscriptionUsage>();
  private readonly codexQuotaProbeCache = new Map<string, { at: number; usage: SubscriptionUsage | null }>();
  private readonly codexQuotaProbeInFlight = new Map<string, Promise<SubscriptionUsage | null>>();
  private readonly staleAfterLoginHosts = new WeakSet<ManagedHost>();
  private readonly hasCustomHostFactory: boolean;
  private readonly hasCustomExec: boolean;
  private readonly readCodexQuotaFn?: (accountId: string | null) => Promise<SubscriptionUsage | null>;
  private readonly museCliAuthCache = new Map<string, { at: number; ok: boolean }>();
  private resolvedAutoProvider: { providerId: ProviderId; accountId: string | null } | null = null;
  private voiceExtraFlagsUnsupported = false;
  private orchestratorExtraFlagsUnsupported = false;
  private focusedUiContext: { sessionId: string | null; projectCwd: string | null; route: string | null; updatedAt: number } = {
    sessionId: null,
    projectCwd: null,
    route: null,
    updatedAt: 0,
  };

  constructor(serverOpts: ServerOptions = {}) {
    this.hasCustomHostFactory = serverOpts.hostFactory !== undefined;
    this.hasCustomExec = serverOpts.exec !== undefined;
    this.readCodexQuotaFn = serverOpts.readCodexQuota;
    this.providerHostFactory = serverOpts.providerHostFactory;
    this.masterKey = serverOpts.masterKey ?? null;
    this.machineBackendOption = serverOpts.machineBackend;
    this.machineBackendOptions = serverOpts.machineBackendOptions;
    this.machineEscapeMonitorOption = serverOpts.machineEscapeMonitor;
    if (serverOpts.machineControl) {
      this.attachMachineControl(serverOpts.machineControl);
    }

    this.hostStartTimeoutMs = resolveHostStartTimeoutMs({
      option: serverOpts.hostStartTimeoutMs,
      env: process.env[HOST_START_TIMEOUT_ENV],
      warn: (msg) => this.log(msg),
    });

    this.hostWaits = { ...DEFAULT_HOST_WAITS, ...(serverOpts.hostWaits ?? {}) };

    const resolvedToken =
      serverOpts.token !== undefined ? serverOpts.token : (process.env["ANCILLA_SERVER_TOKEN"]?.trim() || null);

    const cloudMode = serverOpts.cloudMode === true;
    this.options = {
      port: serverOpts.port ?? 3127,
      host: serverOpts.host ?? "127.0.0.1",
      dataDir: serverOpts.dataDir ?? ":memory:",
      staticDir: serverOpts.staticDir ? resolve(serverOpts.staticDir) : null,
      token: resolvedToken,
      hmacSessionCookies: cloudMode ? true : serverOpts.hmacSessionCookies,
      publicHealth: serverOpts.publicHealth,
      residentMode: serverOpts.residentMode,
      tokenFile: serverOpts.tokenFile ?? null,
      connectorFetch: serverOpts.connectorFetch,
      connectorOpener: serverOpts.connectorOpener,
      companionTls: cloudMode ? (serverOpts.companionTls === true ? true : false) : serverOpts.companionTls,
      companionTlsHost: serverOpts.companionTlsHost ?? "0.0.0.0",
      companionTlsPort: serverOpts.companionTlsPort,
      remoteUrl: serverOpts.remoteUrl ?? null,
      tunnel: serverOpts.tunnel,
      mdns: cloudMode ? false : serverOpts.mdns,
      cloudMode,
      requireMasterKey: serverOpts.requireMasterKey === true,
      allowNonLoopbackCloud: serverOpts.allowNonLoopbackCloud === true,
      workspaceRoots: normalizeWorkspaceRoots(serverOpts.workspaceRoots),
      backupDir: serverOpts.backupDir,
      allowOrigins: serverOpts.allowOrigins ? [...serverOpts.allowOrigins] : [],
      allowHosts: serverOpts.allowHosts ? [...serverOpts.allowHosts] : [],
      platform: serverOpts.platform ?? process.platform,
      distro: serverOpts.distro,
      musePath: serverOpts.musePath,
      runtime: serverOpts.runtime ?? parseRuntimePreference(process.env["ANCILLA_MUSE_RUNTIME"]),
      syncSessionNames: serverOpts.syncSessionNames === true,
      wslEnv: { ...(serverOpts.wslEnv ?? {}) },
      findNativeMuse: serverOpts.findNativeMuse,
      hostFactory:
        serverOpts.hostFactory ??
        ((target) =>
          new AncillaMspHost(target, undefined, undefined, {
            startTimeoutMs: this.hostStartTimeoutMs,
            log: (entry) => this.log(entry),
          })),
      home: serverOpts.home ?? homedir(),
      autoSettleDays: serverOpts.autoSettleDays === undefined ? 3 : serverOpts.autoSettleDays,
      exec: serverOpts.exec ?? defaultExec,
      shellRunner:
        serverOpts.shellRunner ??
        ((command, args) =>
          runCapture(command, args, undefined, SHELL_TIMEOUT_MS, { pending: this.pendingCaptures })),
      bootSweepRetryMs: serverOpts.bootSweepRetryMs ?? BOOT_SWEEP_RETRY_MS,
      loginSpawn: serverOpts.loginSpawn ?? defaultLoginSpawn,
    };

    this.trustedHosts = trustedHostSet(this.options.allowHosts, this.options.allowOrigins, this.options.host);
    this.enforceHost = isLoopbackBind(this.options.host) || parseAllowHosts(this.options.allowHosts).hosts.length > 0;

    const startupEnvConfig = process.env["ANCILLA_RESEARCH_STARTUP_MS"];
    this.researchStartupOverride = { option: serverOpts.researchStartupMs, env: startupEnvConfig };
    if (startupEnvConfig !== undefined && startupEnvConfig.trim() !== "" && startupEnvMs(startupEnvConfig) === null) {
      this.log(
        `ignoring ANCILLA_RESEARCH_STARTUP_MS=${JSON.stringify(startupEnvConfig)}: it takes whole milliseconds, ${MIN_RESEARCH_STARTUP_ENV_MS} or more (for example 180000).`,
      );
    }

    this.opener = serverOpts.opener ?? defaultOpener(this.options.platform);
    this.sse = new SseBroadcaster({
      maxBacklogBytes: serverOpts.sseMaxBacklogBytes,
      stallMs: serverOpts.sseStallMs,
    });
    this.attachmentWriter = serverOpts.attachmentWriter ?? writeAttachment;

    this.profiles =
      serverOpts.profiles ??
      createProfileManager({
        home: this.options.home,
        platform:
          this.options.platform === "win32"
            ? "win32"
            : this.options.platform === "darwin"
              ? "darwin"
              : "linux",
        ...(this.options.musePath ? { musePath: this.options.musePath } : {}),
      });

    this.linuxInstaller =
      serverOpts.linuxInstaller ??
      new LinuxMuseInstaller({ platform: this.options.platform, home: this.options.home });

    this.providerCliInstaller =
      serverOpts.providerCliInstaller ??
      new ProviderCliInstaller({
        managedCliRoot: managedCliRootForDataDir(this.options.dataDir),
        platform:
          this.options.platform === "win32" || this.options.platform === "darwin" || this.options.platform === "linux"
            ? this.options.platform
            : process.platform,
      });

    this.subscriptionReader =
      serverOpts.subscriptionReader ??
      new MuseSubscriptionReader({
        runUsage: (cliReq) => this.runMuseUsage(cliReq),
      });

    this.wslQuota = serverOpts.wslQuota ?? {};
    this.wslHomes = new WslHomes({
      run: (linuxDistro) => this.askWslHome(linuxDistro),
      timeoutMs: this.wslQuota.homeTimeoutMs ?? WSL_HOME_TIMEOUT_MS,
      retryMs: this.wslQuota.retryMs ?? WSL_HOME_RETRY_MS,
    });

    this.researchEngine = serverOpts.researchEngine ?? runResearch;
    this.researchMaxWorkers = serverOpts.researchMaxWorkers;
    this.tailscaleIdentity = new TailscaleIdentityVerifier(
      this.hasCustomExec ? { exec: this.toFleetExec() } : {},
    );

    this.ownerDeps = {
      ...defaultOwnerLockDeps((line) => this.log(line)),
      ...(serverOpts.ownerLock ?? {}),
    };
    this.bootStartedAt = this.ownerDeps.now();
    this.bootBudgetMs = serverOpts.bootBudgetMs ?? BOOT_BUDGET_MS;

    this.ownerLock = claimOwnerLock(
      this.options.dataDir,
      {
        instanceId: this.instanceId,
        pid: process.pid,
        host: this.options.host,
        startedAt: new Date(this.bootStartedAt).toISOString(),
        ancillaVersion: ANCILLA_VERSION,
        platform: process.platform,
        ...(serverOpts.residentMode ? { mode: "resident" as const } : {}),
        ...(serverOpts.tokenFile ? { tokenFile: serverOpts.tokenFile } : {}),
      },
      this.ownerDeps,
      { enabled: serverOpts.dataDirLock !== false },
    );

    const disableHostRegistry =
      serverOpts.disableHostRegistry !== undefined
        ? serverOpts.disableHostRegistry
        : this.hasCustomExec && !process.env["ANCILLA_RUNTIME_REGISTRY_PATH"]?.trim();
    this.localRuntime =
      serverOpts.localRuntime !== undefined
        ? serverOpts.localRuntime
        : !this.options.cloudMode && this.options.dataDir !== ":memory:"
          ? new LocalRuntimeManager({
              dataDir: this.options.dataDir,
              disableHostRegistry,
              log: (line) => this.log(line),
              onStateChange: () => {
                this.notifyLocalRuntimeChanged({ fleetInvalidated: true });
              },
              onAnsweringChange: () => this.notifyLocalAnsweringChanged(),
            })
          : null;

    if (this.ownerLock.state !== "contended") {
      this.openStore();
    }

    this.companionTlsStore = new CompanionTlsStore(this.options.dataDir);
    this.hotspotStartup = new HotspotStartupPreference(this.options.dataDir);
    this.companionTunnel = new CompanionTunnelAdapter({
      log: (line) => this.log(line),
      onRemoteHostChanged: (prevHost, nextHost) => {
        if (prevHost) this.dynamicTrustedHosts.delete(prevHost);
        if (nextHost) this.dynamicTrustedHosts.add(nextHost);
      },
    });

    this.server = createServer((req, res) => {
      void this.route(req, res).catch((err) => this.fail(res, 500, String(err)));
    });

    this.server.on("upgrade", (req, socket, head) => {
      void this.upgrade(req, socket, head).catch(() => undefined);
    });
  }
  private browserFor(): BrowserService {
    this.browserService ??= new BrowserService({
      dataDir: this.options.dataDir,
      log: (line) => this.log(line),
      // The assistant's pages are asked about before they load; the person's own tabs never are.
      siteGate: (request) => this.browseGate().decide(request),
      // Only origins explicitly granted signed-in sharing receive cookies from the persistent Browser profile.
      signInGate: (request) => this.browseGate().shouldShareSignIn(request),
      // A form is sent only when the person says so on the screen, every time.
      commitGate: (request) => this.browseGate().decideCommit(request),
      // A download of the assistant's browser is saved only into a folder the person chooses on the screen.
      downloadGate: (request) => this.browseGate().decideDownload(request),
      // A file upload of the assistant's browser attaches only local files the person chooses on the screen.
      uploadGate: (request) => this.browseGate().decideUpload(request),
    });
    return this.browserService;
  }

  /** The sites the assistant's browser may open: the saved rules, and the question the person is looking at. */
  private browseGate(): BrowseSites {
    // With an in-memory data folder (tests) the rules last as long as the process.
    this.browseSites ??= new BrowseSites(this.options.dataDir === ":memory:" ? null : join(this.options.dataDir, "browser", "sites.json"), () => this.browseRunnerFor());
    return this.browseSites;
  }

  /** The assistant's browser at work: made on first use, it runs the web tasks the executive makes. */
  private browseRunnerFor(): BrowseRunner {
    this.browseRunner ??= new BrowseRunner({
      service: () => this.browserFor(),
      brain: () => this.voiceFor().browseBrain(),
      gate: this.browseGate().gate,
      log: (line) => this.log(line),
    });
    return this.browseRunner;
  }

  /** Which accounts are connected, and what was done with them: made on first use, kept in the data folder. */
  private connectorsFor(): { registry: ConnectorRegistry; audit: AuditLog } {
    if (!this.connectorState) {
      const inMemory = this.options.dataDir === ":memory:";
      const folder = inMemory ? null : join(this.options.dataDir, "connectors");
      const log = (line: string): void => this.log(line);
      const audit = new AuditLog(folder ? join(folder, "activity.jsonl") : null, log);
      const secrets = new FileSecretStore(folder ? join(folder, "secrets.json") : null, () => Date.now(), log, this.masterKey);
      const opener = this.options.connectorOpener ?? makeOpener(ANCILLA_VERSION, this.options.connectorFetch);
      this.connectorState = {
        registry: new ConnectorRegistry({
          file: folder ? join(folder, "connectors.json") : null,
          secrets,
          audit,
          open: opener,
          ...(this.options.connectorFetch ? { fetchImpl: this.options.connectorFetch } : {}),
          log,
        }),
        audit,
      };
      if (this.options.cloudMode && folder !== null) {
        this.connectorState.registry.gceReaper.start(60_000);
      }
    }
    return this.connectorState;
  }

  /** The reading agent at work on a connected account: made on first use, it runs the connector tasks the executive makes. */
  private connectorRunnerFor(): ConnectorRunner {
    this.connectorRunner ??= new ConnectorRunner({
      registry: this.connectorsFor().registry,
      brain: () => this.voiceFor().browseBrain(),
      log: (line) => this.log(line),
    });
    return this.connectorRunner;
  }

  /** Opens the in-process desktop watcher on demand. */
  private sentinelHostFor(): SentinelHost {
    if (!this.sentinelHost) {
      const folder = this.options.dataDir === ":memory:" ? null : join(this.options.dataDir, "sentinel");
      this.sentinelHost = new SentinelHost({
        dir: folder,
        makeService: () =>
          new SentinelService({
            dir: folder,
            collector: new PowerShellCollector({ dir: folder ?? join(tmpdir(), "ancilla-sentinel"), log: (line) => this.log(line) }),
            emit: (event) => this.emit("ancilla", event),
            log: (line) => this.log(line),
          }),
        log: (line) => this.log(line),
      });
    }
    return this.sentinelHost;
  }

  private resolveActiveResidentLocalModel(): {
    modelId: string;
    baseUrl: string;
    apiKey: string | null;
    contextWindowTokens: number | null;
  } | null {
    try {
      // 1. Prefer an actually resident conversational model in the built-in local runtime
      // so background helpers (read/write steps, thread titling) reuse warm VRAM without
      // triggering a cold reload or picking non-conversational specialist models like cellgemma.
      if (this.localRuntime?.enabled) {
        const readyConversational = this.localRuntime
          .listInstances()
          .filter((inst) => {
            if (inst.status !== "ready") return false;
            const cat = this.localRuntime?.resolveCatalogModel(inst.modelId);
            if (cat?.isConversational === false) return false;
            if (extractKnownModelMeta(inst.modelId)?.isConversational === false) return false;
            return true;
          })
          .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
        const warm = readyConversational[0];
        if (warm) {
          const localMeshAcct = this.store.getProviderAccount("api-mesh-local");
          const listenAddr = this.server.address();
          const localPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : this.options.port;
          const baseUrl = localMeshAcct?.apiBaseUrl || `http://127.0.0.1:${localPort}/api/mesh/v1`;
          return {
            modelId: warm.modelId,
            baseUrl,
            apiKey: localMeshAcct ? this.resolveAccountApiKey(localMeshAcct) : null,
            contextWindowTokens: warm.contextLength,
          };
        }
      }

      const candidates: Array<{ session: SessionRecord; active: boolean }> = [];
      for (const proj of this.store.listProjects({ includeHidden: true })) {
        for (const sess of this.store.listSessionsByProject(proj.id, { includeArchived: true })) {
          if (sess.providerId !== "api" || !sess.modelId) continue;
          if (
            extractKnownModelMeta(sess.modelId)?.isConversational === false ||
            this.localRuntime?.resolveCatalogModel(sess.modelId)?.isConversational === false
          ) {
            continue;
          }
          const isActive = this.live.get(sess.id)?.activeTurnId !== null;
          candidates.push({ session: sess, active: isActive });
        }
      }
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => {
        if (a.active !== b.active) return a.active ? -1 : 1;
        return b.session.activityAt.localeCompare(a.session.activityAt);
      });
      for (const { session } of candidates) {
        const account = session.accountId ? this.store.getProviderAccount(session.accountId) : null;
        if (!account || account.providerId !== "api") continue;
        const baseUrl = account.apiBaseUrl ?? "";
        if (!baseUrl || !this.isLocalApiAccount(account)) continue;
        const modelId = session.modelId!;
        const win =
          extractModelMetadataFromOpenAiPayload(JSON.stringify({ object: "list", data: [{ id: modelId }] })).modelDetails[
            modelId
          ]?.contextLength ?? null;
        return {
          modelId,
          baseUrl,
          apiKey: this.resolveAccountApiKey(account),
          contextWindowTokens: win,
        };
      }
    } catch {
      /* store may be closed */
    }
    return null;
  }

  /** Runs read-only project steps on the configured non-Muse assistant model when Muse CLI is not reachable. */
  private fallbackReadFor(): FallbackReadRunner {
    return {
      available: () => {
        const voice = this.voiceFor();
        const b = voice.assistantBrain();
        const isApiBrain =
          b.kind === "openai" ||
          b.kind === "anthropic" ||
          b.kind === "google" ||
          (b.kind === "provider" && b.providerId === "api");
        if (!isApiBrain) return { ok: false };
        const chosen = voice.browseBrain();
        return chosen.problem ? { ok: false } : { ok: true, label: chosen.brain.label };
      },
      run: async ({ cwd, prompt, signal }) => {
        const chosen = this.voiceFor().browseBrain();
        if (chosen.problem) return { ok: false, error: chosen.problem };
        const norm = normalizeCwd(cwd);
        const root = await this.workspaceRootFor(norm);
        const resident = this.resolveActiveResidentLocalModel();
        return runBrainReadStep({
          brain: chosen.brain,
          root,
          displayRoot: norm,
          prompt,
          signal,
          ...(resident
            ? {
                residentModelId: resident.modelId,
                resolveResidentModelId: () => this.resolveActiveResidentLocalModel()?.modelId ?? null,
                switchToResidentBrain: (modelId) => {
                  const cur = this.resolveActiveResidentLocalModel();
                  if (!cur) return null;
                  return new OpenAiCompatibleProvider({
                    baseUrl: cur.baseUrl,
                    model: modelId,
                    apiKey: cur.apiKey,
                    local: true,
                    enableThinking: false,
                  });
                },
                ...(resident.contextWindowTokens ? { contextWindowTokens: resident.contextWindowTokens } : {}),
              }
            : {}),
        });
      },
    };
  }

  /** Runs authorized project write steps on the configured non-Muse assistant model when Muse CLI is not reachable. */
  private fallbackWriteFor(): FallbackWriteRunner {
    return {
      available: () => {
        const voice = this.voiceFor();
        const b = voice.assistantBrain();
        const isApiBrain =
          b.kind === "openai" ||
          b.kind === "anthropic" ||
          b.kind === "google" ||
          (b.kind === "provider" && b.providerId === "api");
        if (!isApiBrain) return { ok: false };
        const chosen = voice.browseBrain();
        return chosen.problem ? { ok: false } : { ok: true, label: chosen.brain.label };
      },
      run: async ({ cwd, prompt, signal }) => {
        const chosen = this.voiceFor().browseBrain();
        if (chosen.problem) return { ok: false, error: chosen.problem, changedFiles: [] };
        const norm = normalizeCwd(cwd);
        const root = await this.workspaceRootFor(norm);
        const resident = this.resolveActiveResidentLocalModel();
        return runBrainWriteStep({
          brain: chosen.brain,
          root,
          displayRoot: norm,
          prompt,
          signal,
          ...(resident
            ? {
                residentModelId: resident.modelId,
                resolveResidentModelId: () => this.resolveActiveResidentLocalModel()?.modelId ?? null,
                switchToResidentBrain: (modelId) => {
                  const cur = this.resolveActiveResidentLocalModel();
                  if (!cur) return null;
                  return new OpenAiCompatibleProvider({
                    baseUrl: cur.baseUrl,
                    model: modelId,
                    apiKey: cur.apiKey,
                    local: true,
                    enableThinking: false,
                  });
                },
                ...(resident.contextWindowTokens ? { contextWindowTokens: resident.contextWindowTokens } : {}),
              }
            : {}),
        });
      },
    };
  }

  /** Shared pending-authorization queue for live calls and interactive approvals. */
  private authorizationsFor(): AuthorizationHub {
    if (!this.authorizationHub) {
      this.authorizationHub = new AuthorizationHub();
      this.authorizationHub.subscribe((current) => {
        this.emit("ancilla", {
          type: "companion-approval",
          current,
          pending: this.authorizationHub?.list() ?? [],
        });
      });
    }
    return this.authorizationHub;
  }

  /** Opens or reuses a tab in Ancilla's integrated browser (`you` for localhost dev servers, `assistant` for external URLs). */
  private async openAncillaTabFor(url: string): Promise<{ id: string; url: string; title: string }> {
    const parsed = new URL(url);
    const local = hostKind(parsed.hostname) === "local";
    const preferred = local ? "you" : "assistant";
    if (preferred === "assistant" && isRestrictedAssistantUrl(url)) {
      throw new BrowserError("blocked", "Automated assistant browsing is disabled on Meta consumer sites; open it in your own Browser tab instead.");
    }
    const browser = this.browserFor();
    const sameAddress = (a: string, b: string): boolean => {
      try {
        const ua = new URL(a);
        const ub = new URL(b);
        return ua.origin === ub.origin && (ua.pathname || "/") === (ub.pathname || "/") && ua.search === ub.search && ua.hash === ub.hash;
      } catch {
        return a === b;
      }
    };
    const tabs = await browser.listTabs();
    const existing = tabs.find((t) => t.context === preferred && sameAddress(t.url, url)) ?? (local ? tabs.find((t) => sameAddress(t.url, url)) : undefined);
    if (existing) {
      await browser.activateTab(existing.id).catch(() => undefined);
      const refreshed = await browser.navigate(existing.id, url);
      return { id: refreshed.id, url: refreshed.url, title: refreshed.title };
    }
    const blank = preferred === "you" ? tabs.find((t) => t.context === "you" && (t.url === "about:blank" || t.url === "")) : undefined;
    if (blank) {
      await browser.activateTab(blank.id).catch(() => undefined);
      const nav = await browser.navigate(blank.id, url);
      return { id: nav.id, url: nav.url, title: nav.title };
    }
    if (tabs.length >= 8) {
      const reuse = tabs.find((t) => t.context === "assistant") ?? tabs[0];
      if (reuse) {
        const nav = await browser.navigate(reuse.id, url);
        return { id: nav.id, url: nav.url, title: nav.title };
      }
    }
    const opened = await browser.openTab(preferred, url);
    return { id: opened.id, url: opened.url, title: opened.title };
  }

  /** Authorized process, dev-server, URL, and editor launcher shared across models and call sessions. */
  private launcherFor(): LaunchManager {
    this.launchManager ??= new LaunchManager({
      planCommand: (cwd, command) => this.planWorkspaceCommand(cwd, command),
      openPath: (localPath, target) => this.opener(localPath, target),
      openAncillaBrowser: async (url) => {
        const tab = await this.openAncillaTabFor(url);
        return { url: tab.url, title: tab.title };
      },
      grantOrigin: (origin) => this.browseGate().grantSessionOrigin(origin),
      isPreAuthorized: () => {
        try {
          return this.store.getYoloSettings().enabled;
        } catch {
          return false;
        }
      },
      authorizations: this.authorizationsFor(),
      log: (line) => this.log(line),
    });
    return this.launchManager;
  }

  /** Resolves a stored project folder synchronously to a path readable on this machine's filesystem. */
  private syncLocalRootFor(cwd: string): string {
    try {
      return resolveUserPath(cwd, {
        platform: this.options.platform ?? process.platform,
        home: this.options.home ?? homedir(),
        distro: this.wslDistro(),
      }).local;
    } catch {
      return this.localPathFor(cwd);
    }
  }

  /** Provider-independent workspace inspection, launch, and live page/animation diagnostic dependencies for calls. */
  private workspaceVoiceDeps(): WorkspaceVoiceDeps {
    const nameOf = (cwd: string, displayName?: string | null): string =>
      (displayName && displayName.trim()) || cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
    const toRef = (cwd: string, displayName?: string | null): WorkspaceProjectRef => ({
      name: nameOf(cwd, displayName),
      cwd: this.syncLocalRootFor(cwd),
      displayCwd: cwd,
    });
    return {
      projects: () => {
        try {
          return this.store.listFolders().map((p) => toRef(p.cwd, p.displayName));
        } catch {
          return [];
        }
      },
      currentProject: () => null,
      launcher: this.launcherFor(),
      authorizations: this.authorizationsFor(),
      isPreAuthorized: () => {
        try {
          return this.store.getYoloSettings().enabled;
        } catch {
          return false;
        }
      },
      inspector: {
        available: () => this.browseRunnerFor().available(),
        isSiteAllowed: (origin) => this.browseGate().isAllowedNow(origin),
        grantSite: (origin) => this.browseGate().grantSessionOrigin(origin),
        inspectUrl: async (url) => {
          const tab = await this.openAncillaTabFor(url);
          const browser = this.browserFor();
          await browser.waitLoaded(tab.id, 3000).catch(() => undefined);
          await new Promise<void>((r) => setTimeout(r, 200));
          const [diagnostics, snap] = await Promise.all([
            browser.diagnosePage(tab.id),
            browser.snapshot(tab.id, { maxChars: 2400 }).catch(() => ({ text: "", refs: 0, truncated: false })),
          ]);
          return {
            url: diagnostics.url || tab.url,
            title: diagnostics.title || tab.title,
            diagnostics,
            snapshotText: snap.text,
          };
        },
      },
    };
  }

  /**
   * Muse host adapter dedicated to live voice calls: honours standing YOLO posture (`allowAll`), defaults spoken turns
   * to `medium` reasoning effort so `muse-spark-1.3` answers promptly instead of burning 25s on Max thinking, and bridges
   * live `approval/requested` frames into `AuthorizationHub` so the user can approve from the call card or by voice.
   */
  private voiceMuseHost(): MuseBrainHost {
    const base = this.assistantHost();
    const yolo = (): boolean => {
      try {
        return this.store.getYoloSettings().enabled;
      } catch {
        return false;
      }
    };
    const describeSubject = (params: Record<string, unknown>): { title: string; detail: string; allowLabel: string } => {
      const info = approvalSubjectOf(params);
      const subject = asRecord(params["subject"]);
      const cmd = str(subject?.["command"]) ?? str(params["command"]);
      if (cmd) return { title: "Allow command in thread", detail: cmd.slice(0, 220), allowLabel: "Allow" };
      const path = str(subject?.["path"]) ?? str(subject?.["filePath"]) ?? str(params["path"]);
      if (path) return { title: `Allow ${info.kind === "fileWrite" ? "file write" : "file access"}`, detail: path.slice(0, 220), allowLabel: "Allow" };
      const host = str(subject?.["host"]) ?? str(subject?.["url"]) ?? str(params["url"]);
      if (host) return { title: "Allow network access", detail: host.slice(0, 220), allowLabel: "Allow" };
      return {
        title: info.toolName ? `Allow ${info.toolName}` : "Allow action in thread",
        detail: str(params["reason"]) ?? str(subject?.["description"]) ?? info.kind,
        allowLabel: "Allow",
      };
    };
    return {
      ...base,
      startSession: async ({ cwd, account, providerId, title, modelId }) => {
        const effectiveProvider = providerId ? this.normalizeProviderId(providerId) : "muse";
        const posture: HostPosture = effectiveProvider === "muse" ? "voice" : "coding";
        const created = await this.startSession(
          normalizeCwd(cwd),
          yolo() ? "allowAll" : undefined,
          modelId ?? undefined,
          account,
          effectiveProvider,
          posture,
        );
        const sessionId = String(created["sessionId"]);
        const reportedModelId = typeof created["modelId"] === "string" && created["modelId"] !== "" ? created["modelId"] : null;
        try {
          this.store.updateSession(sessionId, { title, titleSource: "user" });
        } catch (error) {
          this.log(`a call's thread could not be named: ${errorInfo(error).message}`);
        }
        return { sessionId, modelId: reportedModelId };
      },
      openSession: async (sessionId, expected) => {
        const found = this.store.findSession(sessionId);
        if (expected) {
          if (!found) return { ok: false, modelId: null };
          const project = found.session.generalWorkspace ? null : normalizeCwd(found.cwd);
          if (expected.project !== undefined && (expected.project ? normalizeCwd(expected.project) : null) !== project) {
            return { ok: false, modelId: null };
          }
          if (expected.providerId && this.normalizeProviderId(found.session.providerId) !== this.normalizeProviderId(expected.providerId)) {
            return { ok: false, modelId: null };
          }
          if (expected.account !== undefined && (found.session.accountId ?? null) !== (expected.account ?? null)) {
            return { ok: false, modelId: null };
          }
        }
        if (
          found &&
          this.normalizeProviderId(found.session.providerId) === "muse" &&
          found.session.hostPosture !== "voice" &&
          !this.sessionHosts.has(sessionId)
        ) {
          try {
            this.store.updateSession(sessionId, { hostPosture: "voice" });
          } catch {
            // Best-effort posture migration before loading onto the dedicated voice host.
          }
        }
        const ok = (await base.openSession?.(sessionId)) ?? true;
        if (ok && yolo()) {
          const managed = await this.hostForSession(sessionId).catch(() => null);
          if (managed) {
            await this.applyApprovalMode(managed.manager, sessionId, "allowAll").catch(() => undefined);
          }
        }
        const modelId = ok ? (this.store.findSession(sessionId)?.session.modelId ?? null) : null;
        return { ok, modelId };
      },
      warmHost: async (cwd, account, providerId) => {
        if (!cwd) return;
        const effectiveProvider = providerId ? this.normalizeProviderId(providerId) : "muse";
        const posture: HostPosture = effectiveProvider === "muse" ? "voice" : "coding";
        await this.hostFor(normalizeCwd(cwd), account, effectiveProvider, posture);
      },
      startTurn: async ({ sessionId, text, displayText, reasoningEffort }) => {
        const managed = await this.hostForSession(sessionId);
        if (yolo()) {
          await this.applyApprovalMode(managed.manager, sessionId, "allowAll").catch(() => undefined);
        }
        if (reasoningEffort !== undefined && isReasoningEffortOrNull(reasoningEffort)) {
          await this.applyEffort(managed.manager, sessionId, reasoningEffort).catch(() => undefined);
        }
        this.wake(sessionId);
        const live = this.liveFor(sessionId);
        const sentAtRevision = ++live.activityRevision;
        let ack;
        try {
          ack = await managed.manager.sendTurn(sessionId, text, {
            displayText,
            ...(reasoningEffort !== undefined && isReasoningEffortOrNull(reasoningEffort) ? { reasoningEffort } : {}),
          });
        } catch (error) {
          const info = errorInfo(error);
          if (/timed? ?out|timeout|aborted|socket|ECONNRESET|EPIPE/i.test(info.message) && info.status >= 500) {
            throw new AmbiguousStartError(info.message);
          }
          throw Object.assign(new Error(info.message), { kind: info.kind });
        }
        if (!ack.turnId) {
          throw new AmbiguousStartError(`${this.hostProviderName(managed.providerId)} accepted the prompt but named no turn`);
        }
        this.afterTurnAccepted(sessionId, managed, ack, live, sentAtRevision);
        return { turnId: ack.turnId };
      },
      onApprovalRequested: ({ sessionId, turnId, params }) => {
        const approvalId = str(params["approvalId"]);
        if (!approvalId) return;
        if (yolo()) {
          const planned = planApproval(params, true, "");
          void this.managerForSession(sessionId)
            .then((manager) =>
              manager.decideApproval({
                sessionId,
                approvalId,
                requirementId: planned ? planned.requirementId : (params["currentRequirementId"] ?? params["requirementId"] ?? null),
                choiceId: planned ? planned.choiceId : "allow_once",
                feedback: null,
              }),
            )
            .catch(() => undefined);
          return;
        }
        const desc = describeSubject(params);
        this.authorizationsFor().request({
          id: `muse_${approvalId}`,
          kind: "muse-approval",
          title: desc.title,
          detail: desc.detail,
          allowLabel: desc.allowLabel,
          denyLabel: "Deny",
          createdTurn: 0,
          inFlightMuse: true,
          onDecide: async (allow) => {
            const manager = await this.managerForSession(sessionId);
            const planned = planApproval(params, allow, allow ? "" : "Denied by user during voice call.");
            try {
              await manager.decideApproval({
                sessionId,
                approvalId,
                requirementId: planned ? planned.requirementId : (params["currentRequirementId"] ?? params["requirementId"] ?? null),
                choiceId: planned ? planned.choiceId : allow ? "allow_once" : "deny_once",
                feedback: planned ? planned.feedback : null,
              });
              return { ok: true, message: allow ? "Approved in thread." : "Denied." };
            } catch (error) {
              if (!allow) {
                await manager.interruptTurn(sessionId, turnId || undefined, false).catch(() => undefined);
                return { ok: true, message: "Denied." };
              }
              return { ok: false, message: errorInfo(error).message };
            }
          },
        });
      },
      onApprovalResolved: (approvalId) => {
        this.authorizationsFor().cancel(`muse_${approvalId}`);
      },
      watch: (sessionId, handler) => this.onSessionNotification(sessionId, (method, params) => handler(method, params)),
    };
  }

  /** The voice, made on first use. */
  private voiceFor(): VoiceService {
    if (!this.voiceService) {
      this.voiceService = new VoiceService({
        workers: () => voiceWorkers(this.store.listProviderAccounts(), this.store.listSessionModelSelections(), this.voiceService?.settings.get().automaticTaskWorkers),
        dataDir: this.options.dataDir,
        masterKey: this.masterKey,
        assistant: (create) => this.assistantFor(create),
        log: (line) => this.log(line),
        // The same four things a task uses to run in a Muse thread: a call thinks in one, and shows in the sidebar like any other.
        museHost: this.voiceMuseHost(),
        harness: this.harnessReader(),
        // The model that browses is the voice's own; Muse is run with no tools of its own (see browser/muse-brain.ts).
        museExec: async (args, limits, accountId) => {
          const plan = await this.planMuseExec(args, accountId ?? null);
          return this.options.exec(plan.command, plan.args, { ...(plan.env ? { env: plan.env } : {}), timeoutMs: limits.timeoutMs, signal: limits.signal });
        },
        resolveApiAccount: (accountId) => {
          const account = accountId ? this.store.getProviderAccount(accountId) : null;
          if (!account || account.providerId !== "api") return null;
          const baseUrl = account.apiBaseUrl ?? "https://api.openai.com/v1";
          return {
            apiKind: account.apiKind ?? "openai",
            baseUrl,
            apiKey: this.resolveAccountApiKey(account),
            defaultModelId: account.defaultModelId,
            label: account.name || "API",
            local: this.isLocalApiAccount(account),
          };
        },
        providerName: (rawProviderId, accountId) => {
          const pid = this.normalizeProviderId(rawProviderId);
          const base = descriptorForProvider(pid).displayName;
          if (pid === "muse") return accountId ? `${base} (${accountId})` : base;
          if (accountId) {
            const acct = this.store.getProviderAccount(accountId);
            if (acct?.name) return pid === "api" ? acct.name : `${base} (${acct.name})`;
            return `${base} (${accountId})`;
          }
          return base;
        },
        projectDefault: (cwd) => ({ ...this.threadProvider(cwd), modelId: null }),
        museAvailable: () => {
          if (this.hasCustomHostFactory) return true;
          if ([...this.hosts.values()].some((h) => h.providerId === "muse")) return true;
          return this.envCache ? this.envCache.value.museFound : null;
        },
        ensureProviderReady: async () => {
          await this.resolveDefaultThreadProvider();
        },
        browse: this.browseRunnerFor(),
        // The accounts the call may read: only those connected and switched on are named to it.
        connectors: {
          usable: () => {
            const { registry } = this.connectorsFor();
            return registry.usable().map((id) => ({ id, name: registry.view(id).name }));
          },
          available: (id) => this.connectorRunnerFor().available(id),
        },
        workspace: this.workspaceVoiceDeps(),
        computer: {
          terminal: this.terminalSessions,
          ancilla: this.ancillaControlBridge(),
          authorizations: this.authorizationsFor(),
          machineControl: () => this.machineControlFor(),
          isPreAuthorized: () => {
            try {
              return this.store.getYoloSettings().enabled;
            } catch {
              return false;
            }
          },
          log: (line) => this.log(line),
        },
        authorizations: this.authorizationsFor(),
        onUtteranceRecorded: (ev) => {
          this.emit("ancilla", {
            type: "companion-turn",
            conversationId: ev.conversationId,
            turn: ev.turn,
            role: ev.role,
            serverSeq: ev.serverSeq,
            source: ev.source ?? "voice",
          });
        },
        onUiContextChange: (update) => {
          this.setFocusedUiContext(update);
        },
        localModels: () => {
          const out: string[] = [];
          const seen = new Set<string>();
          const push = (id: string | null | undefined): void => {
            const v = id?.trim();
            if (!v || seen.has(v.toLowerCase())) return;
            seen.add(v.toLowerCase());
            out.push(v);
          };
          for (const alias of this.localRuntime?.getConfig().aliases ?? []) {
            push(alias.name);
          }
          try {
            for (const acct of this.store.listProviderAccounts()) {
              push(acct.defaultModelId);
            }
            for (const sel of this.store.listSessionModelSelections()) {
              push(sel.modelId);
            }
          } catch {
            /* optional */
          }
          return out;
        },
        museCatalogModels: (accountId, options) => {
          const out: string[] = [];
          const seen = new Set<string>();
          const pushAll = (items: readonly string[]): void => {
            for (const id of items) {
              if (!seen.has(id)) {
                seen.add(id);
                out.push(id);
              }
            }
          };
          let hasMuse1415Host = false;
          const dirs: string[] = [];
          const pushDir = (dir: string): void => {
            if (!dirs.includes(dir)) dirs.push(dir);
          };
          const platform = this.options.platform ?? process.platform;
          const home = this.options.home ?? homedir();
          for (const h of this.hosts.values()) {
            if (h.providerId === "muse" && (accountId === undefined || h.accountId === (accountId ?? null))) {
              if (isMuse1415OrNewer(h.serverVersion)) hasMuse1415Host = true;
              if (h.museHome) {
                let modelCatalogDir = join(h.museHome, "model-catalog");
                try {
                  const remoteDir = `${h.museHome.replace(/[\\/]+$/, "")}/model-catalog`;
                  modelCatalogDir = resolveUserPath(remoteDir, {
                    platform,
                    home,
                    distro: this.wslDistro(),
                  }).local;
                } catch {
                  // Fall back to direct path join when museHome cannot be resolved via resolveUserPath.
                }
                pushDir(modelCatalogDir);
              }
            }
          }
          if (!this.hasCustomHostFactory && !accountId) {
            if (platform === "win32") {
              const wslHome = this.wslHomes.peek(this.wslDistro());
              if (wslHome) {
                for (const rel of [".local/share/muse/model-catalog", ".config/muse/model-catalog"]) {
                  try {
                    pushDir(
                      resolveUserPath(`${wslHome.replace(/\/+$/, "")}/${rel}`, {
                        platform,
                        home,
                        distro: this.wslDistro(),
                      }).local,
                    );
                  } catch {
                    // Ignore unmappable WSL home paths.
                  }
                }
              }
            }
            pushDir(join(this.options.home, ".local", "share", "muse", "model-catalog"));
            pushDir(join(this.options.home, ".config", "muse", "model-catalog"));
          }
          for (const dir of dirs) {
            const models = readCachedMuseCatalogSync(dir);
            if (models && models.length > 0) {
              pushAll(models);
              break;
            }
          }
          const museKnownAbsent = this.envCache?.value.museFound === false && !hasMuse1415Host;
          if (!options?.diskOnly && !museKnownAbsent && (hasMuse1415Host || !this.hasCustomHostFactory)) {
            pushAll(META_MUSE_CODE_MODEL_IDS);
          }
          return out;
        },
      });
    }
    return this.voiceService;
  }

  /**
   * A request to open the call's socket. A browser applies no cross-origin rule to a WebSocket, so what `route` does for
   * a request (the host it names, the origin it comes from, the credential it carries) is done here by hand, before the
   * handshake is completed. A page of another site that has the user's cookie still cannot open a call.
   */
  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, opts: { isCompanionTls?: boolean } = {}): Promise<void> {
    const refuse = (status: number, text: string): void => {
      const body = `${text}\n`;
      socket.write(`HTTP/1.1 ${status} ${text.split(".")[0]}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      socket.destroy();
    };
    try {
      let path: string;
      try {
        path = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        refuse(400, "That address is not valid.");
        return;
      }
      if (path !== VOICE_SOCKET_PATH && path !== BROWSER_SOCKET_PATH && path !== BROWSER_WATCH_PATH) {
        refuse(404, "Not found.");
        return;
      }
      if (this.closed) {
        refuse(503, "Ancilla is shutting down.");
        return;
      }
      if (
        this.enforceHost &&
        !this.isRequestHostTrusted(req, opts.isCompanionTls === true) &&
        !this.bearerValid(req) &&
        !(await this.isVerifiedTailnetServeHost(req, path))
      ) {
        this.hostRefusals += 1;
        refuse(403, "This daemon does not answer requests for that host.");
        return;
      }
      const foreign = this.foreignOrigin(req);
      if (foreign !== null && !this.options.allowOrigins.includes(foreign)) {
        refuse(403, "This daemon does not answer that origin.");
        return;
      }
      if (!this.authorized(req, opts)) {
        refuse(401, "Missing or invalid token.");
        return;
      }
      const wsAuth = this.authenticateBearer(req);
      if (wsAuth?.kind === "device" && !isDeviceTokenPathAllowed("GET", path)) {
        refuse(403, "Paired companion devices are not permitted to open this WebSocket.");
        return;
      }
      if (path === BROWSER_SOCKET_PATH) {
        this.browserSockets ??= new BrowserSocketServer(() => this.browserFor(), (line) => this.log(line));
        this.browserSockets.handleUpgrade(req, socket, head);
        return;
      }
      if (path === BROWSER_WATCH_PATH) {
        // The same checks, above, as for the pane: host, origin and token. A watcher only looks.
        this.browserWatchers ??= new BrowserWatchServer(() => this.browserFor(), () => this.browseRunnerFor(), (line) => this.log(line));
        this.browserWatchers.handleUpgrade(req, socket, head);
        return;
      }
      if (!this.voiceSockets) {
        this.voiceSockets = new VoiceSocketServer(() => this.voiceFor(), (line) => this.log(line));
      }
      const auth = this.authenticateBearer(req);
      this.assistant?.preemptSleep("voice_call");
      this.voiceSockets.handleUpgrade(req, socket, head, {
        authenticatedDeviceId: auth?.kind === "device" ? auth.deviceId : null,
      });
    } catch (error) {
      this.log(`a voice socket could not be opened: ${errorInfo(error).message}`);
      refuse(500, "The call could not be opened.");
    }
  }

  /**
   * Opens the database and the research job manager over it. Only once the
   * data folder is this server's: held, shared with another server of this process, taken over, or not lockable.
   */
  private openStore(): void {
    const onDisk = this.options.dataDir !== ":memory:";
    // For a data folder on a network share, where SQLite's write-ahead log cannot work.
    const journal = process.env["ANCILLA_DB_JOURNAL"]?.trim().toLowerCase() === "rollback" ? "rollback" : "wal";
    this.store = new AncillaStore(onDisk ? join(this.options.dataDir, DB_FILE) : ":memory:", { journal });
    if (onDisk && journal === "wal" && this.store.connectionInfo().journalMode !== "wal") {
      this.log(`${DB_FILE} could not be switched to write-ahead logging and keeps its rollback journal until a later start.`);
    }
    this.researchJobs = new ResearchJobManager({
      store: this.store,
      engine: this.researchEngine,
      globalWorkerCap: this.researchMaxWorkers,
      // `muse exec` while the prompt fits the command line for Muse threads, or a turn in the run's control session for non-Muse providers and oversized prompts.
      createModelClient: (run, thread) => {
        const threadProviderId = this.normalizeProviderId(thread.providerId);
        const safeModels = this.sanitizeResearchModels(run.config.models, threadProviderId);
        const safeFallbackModel = this.sanitizeModelForProvider(thread.modelId, threadProviderId);
        const account = thread.accountId ? this.store.getProviderAccount(thread.accountId) : null;
        const directEndpoint =
          (threadProviderId === "api" || account?.providerId === "api") &&
          account &&
          (account.apiKind ?? "openai") === "openai"
            ? (() => {
                const rawBase = (account.apiBaseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
                const v1Base = /\/v\d+[a-z0-9-]*$/i.test(rawBase) ? rawBase : `${rawBase}/v1`;
                return {
                  baseUrl: v1Base,
                  apiKey: this.resolveAccountApiKey(account),
                  local: this.isLocalApiAccount(account),
                };
              })()
            : null;
        const sessionClient = new MuseSessionModelClient({
          host: {
            startControlSession: (modelId, giveUp, override) =>
              this.startResearchSession(thread, "Research control", modelId, giveUp, override),
            subscribe: (sessionId, handler) => this.onSessionNotification(sessionId, handler),
            resolveEndpointForAccount: (provId, acctId) => {
              if (provId !== "api" || !acctId) return null;
              const acct = this.store.getProviderAccount(acctId);
              const direct = directEndpointFromAccount(acct, this.resolveAccountApiKey(acct));
              return direct ? { baseUrl: direct.baseUrl, apiKey: direct.apiKey, local: direct.local } : null;
            },
            log: (message) => this.log(message),
          },
          models: safeModels,
          fallbackModelId: safeFallbackModel,
          startupMs: () => this.researchStartupMs(),
          ...(directEndpoint ? { directEndpoint } : {}),
          ...(this.placementCoordinator && threadProviderId === "api"
            ? {
                placement: {
                  coordinator: this.placementCoordinator,
                  runId: run.id,
                  providerId: threadProviderId,
                  preferredAccountId: thread.accountId,
                  resolveCandidates: (targetModelId) =>
                    this.resolveResearchPlacementCandidates(targetModelId, threadProviderId, thread.accountId),
                },
              }
            : {}),
        });
        if (threadProviderId !== "muse") {
          return sessionClient;
        }
        return new MuseModelClient({
          exec: new MuseExecModelClient({
            exec: this.options.exec,
            plan: (args) => this.planMuseExec(args, thread.accountId),
            models: safeModels,
            fallbackModelId: safeFallbackModel,
            platform: this.options.platform,
            log: (message) => this.log(message),
          }),
          session: sessionClient,
          platform: this.options.platform,
          log: (message) => this.log(message),
        });
      },
      createWorkerRunner: (run, thread, onWorkerUpdate) => {
        const threadProviderId = this.normalizeProviderId(thread.providerId);
        return new MuseSessionWorkerRunner({
          host: {
            startWorkerSession: (task, modelId, giveUp, override) =>
              this.startResearchSession(thread, `Research worker A${task.agentId}`, modelId, giveUp, override),
            subscribe: (sessionId, handler) => this.onSessionNotification(sessionId, handler),
            onWorkerUpdate,
            log: (message) => this.log(message),
          },
          models: this.sanitizeResearchModels(run.config.models, threadProviderId),
          fallbackModelId: this.sanitizeModelForProvider(thread.modelId, threadProviderId),
          startupMs: () => this.researchStartupMs(),
          ...(this.placementCoordinator && threadProviderId === "api"
            ? {
                placement: {
                  coordinator: this.placementCoordinator,
                  runId: run.id,
                  providerId: threadProviderId,
                  preferredAccountId: thread.accountId,
                  resolveCandidates: (targetModelId) =>
                    this.resolveResearchPlacementCandidates(targetModelId, threadProviderId, thread.accountId),
                },
              }
            : {}),
        });
      },
      broadcast: (run) => this.emit("ancilla", { type: "research-run", sessionId: run.sessionId, run }),
      writeReport: (thread, run, report, state) => this.writeResearchReport(thread, run, report, state),
      log: (message) => this.log(message),
    });
    const orchestratorTxnManager =
      this.options.dataDir !== ":memory:"
        ? new NodeWorkspaceTxnManager({
            dataDir: this.options.dataDir,
            store: this.store,
            log: (message) => this.log(message),
          })
        : null;
    const cleanupOrchestratorSession = async (sid: string, control: boolean): Promise<void> => {
      if (control) this.orchestratorControlSessions.delete(sid);
      const hk = this.sessionHosts.get(sid);
      const h = hk ? this.hosts.get(hk)?.handle : undefined;
      if (h) {
        await (h.forgetSessionAsync ? h.forgetSessionAsync(sid) : Promise.resolve(h.forgetSession?.(sid))).catch(() => undefined);
      }
      this.sessionHosts.delete(sid);
      this.live.delete(sid);
      this.researchOrigins.delete(sid);
      this.approvalModeApplied.delete(sid);
      this.effortApplied.delete(sid);
      this.modelTrials.delete(sid);
      this.notifyStats.delete(sid);
    };
    const listRegisteredMeshPeers = (): RegisteredMeshPeerTarget[] => {
      if (this.storeClosed || !this.store) return [];
      const accounts = this.store.listProviderAccounts("api");
      const peers: RegisteredMeshPeerTarget[] = [];
      for (const acct of accounts) {
        if (!acct.id.startsWith("api-mesh-") || acct.id === "api-mesh-local") continue;
        const origin = extractOriginFromApiBaseUrl(acct.apiBaseUrl);
        if (!origin) continue;
        const hostId = acct.id.slice("api-mesh-".length) || acct.id;
        peers.push({
          accountId: acct.id,
          hostId,
          hostname: acct.name || hostId,
          origin,
          apiKey: this.resolveAccountApiKey(acct),
        });
      }
      return peers;
    };

    const fleetExec = this.hasCustomExec ? this.toFleetExec() : undefined;
    const isolateInMemoryServers = this.hasCustomExec && this.options.dataDir === ":memory:";
    this.fleetPoller = new BoundedFleetPoller({
      breakerRegistry: this.hostCircuitBreakers,
      listRegisteredMeshPeers,
      getLocalHardware: async (forceRefresh) => {
        if (this.localRuntime) {
          return this.localRuntime.getHardwareSummary(forceRefresh).catch(() => collectLocalHardware(fleetExec));
        }
        return collectLocalHardware(fleetExec);
      },
      getLocalResidency: () => this.getLocalResidencySnapshot(),
      discoverFleet: async ({ timeoutMs, skipPeerHostIds }) => {
        if (this.closed || this.storeClosed) return null;
        const listenAddr = this.server.address();
        const localPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : this.options.port;
        const tunnel = this.companionTunnel.snapshot();
        const { backendApiKeys } = readMeshBackendConfig(this.options.dataDir);
        const localRuntimeServer = this.localRuntime ? await this.localRuntime.asFleetModelServer() : null;
        const localResidency = this.getLocalResidencySnapshot();
        const snapshot = await discoverTailnetFleet({
          localPort,
          ...(tunnel.remoteUrl ? { currentRemoteUrl: tunnel.remoteUrl } : {}),
          ...(fleetExec ? { exec: fleetExec } : {}),
          ...(isolateInMemoryServers
            ? {
                preloadedServers:
                  localRuntimeServer?.reachable && localRuntimeServer.models.length > 0 ? [localRuntimeServer] : [],
              }
            : {}),
          backendApiKeys,
          localRuntimeServer,
          ...(localResidency.residentInstances ? { localResidentInstances: localResidency.residentInstances } : {}),
          ...(localResidency.queueDepth !== undefined ? { localQueueDepth: localResidency.queueDepth } : {}),
          timeoutMs: 800,
          remoteTimeoutMs: Math.min(timeoutMs, 1_400),
          skipFallbackOnMeshTimeout: true,
          ...(skipPeerHostIds && skipPeerHostIds.size > 0 ? { skipPeerHostIds } : {}),
        });
        this.fleetCache = { at: Date.now(), value: snapshot };
        return snapshot;
      },
      onPeerResidencyChange: () => {
        this.notifyLocalRuntimeChanged({ fleetInvalidated: true });
      },
      log: (message) => this.log(message),
    });

    this.placementCoordinator = new ServerPlacementCoordinator({
      getCatalog: () => this.getOrchestratorCatalog(false),
      getCachedCatalog: () => this.orchestratorCatalogCache?.snapshot ?? null,
      localRuntime: this.localRuntime,
      getLocalRuntime: () => this.localRuntime,
      fleetPoller: this.fleetPoller,
      breakerRegistry: this.hostCircuitBreakers,
      listRegisteredPeers: listRegisteredMeshPeers,
      log: (message) => this.log(message),
    });

    this.orchestratorJobs = new OrchestratorJobManager({
      store: this.store,
      txnManager: orchestratorTxnManager,
      placementCoordinator: this.placementCoordinator,
      onVerifiedSkill: (candidate) => {
        const assistant = this.assistantFor(false);
        assistant?.enqueueVerifiedOrchestratorSkill(candidate);
      },
      createRunner: (_record, thread) =>
        new MultiProviderOrchestratorRunner({
          startSession: (spec) => this.startOrchestratorSession(thread, spec),
          cleanupSession: (sid, control) => {
            void cleanupOrchestratorSession(sid, control);
          },
          cleanupSessionAsync: (sid, control) => cleanupOrchestratorSession(sid, control),
          getSessionCertainty: (sid) => {
            const hk = this.sessionHosts.get(sid);
            const h = hk ? this.hosts.get(hk)?.handle : undefined;
            if (!(h instanceof ApiAgentHost)) return null;
            const metrics = h.getLastRoundCertainty(sid);
            if (!metrics) return null;
            const gate = h.getLastCertaintyGate(sid) ?? evaluateCertaintyGate(metrics);
            return {
              tokenCount: metrics.tokenCount,
              meanLogprob: metrics.meanLogprob,
              perplexity: metrics.perplexity,
              meanEntropyNats: metrics.meanEntropyNats,
              meanMargin: metrics.meanMargin,
              lowConfidenceTokens: metrics.lowConfidenceTokens,
              lowConfidenceRatio: metrics.tokenCount > 0 ? metrics.lowConfidenceTokens / metrics.tokenCount : 0,
              shouldVerify: gate.shouldVerify,
              reasons: [...gate.reasons],
            };
          },
          subscribe: (sessionId, handler) => this.onSessionNotification(sessionId, handler),
          getDirectOpenAiEndpoint: (providerId, accountId) => {
            if (this.providerHostFactory) return null;
            if (providerId !== "api" || !accountId) return null;
            const account = this.store.getProviderAccount(accountId);
            return directEndpointFromAccount(account, this.resolveAccountApiKey(account));
          },
          resolveAccount: (accountId) => (accountId ? this.store.getProviderAccount(accountId) : null),
          readWorkspaceImageBase64: async (relativePath) => {
            if (!thread.hasWorkspace || !thread.cwd) return null;
            if (!relativePath || relativePath.includes("..") || relativePath.includes("\\") || !/\.(?:png|jpe?g|webp|bmp)$/i.test(relativePath)) {
              return null;
            }
            const root = await this.localRootFor(thread.cwd);
            const { abs } = await resolveInRoot(root, relativePath, thread.cwd, { mustExist: true });
            const st = await stat(abs);
            if (!st.isFile() || st.size === 0 || st.size > 20 * 1024 * 1024) return null;
            const bytes = await readFile(abs);
            if (bytes.length === 0 || bytes.length > 20 * 1024 * 1024) return null;
            return bytes.toString("base64");
          },
          localServerBaseUrl: () => {
            const addr = this.server.address();
            const port = typeof addr === "object" && addr ? addr.port : this.options.port;
            if (!port) return null;
            const rawAddr = typeof addr === "object" && addr ? addr.address : this.options.host;
            const host =
              rawAddr === "::1"
                ? "[::1]"
                : !rawAddr || rawAddr === "0.0.0.0" || rawAddr === "::"
                  ? "127.0.0.1"
                  : rawAddr.includes(":")
                    ? `[${rawAddr}]`
                    : rawAddr;
            return `http://${host}:${port}`;
          },
          localServerAuthToken: () => this.options.token ?? null,
          recordDirectUsage: (entry) => {
            const promptTokens = Math.max(0, Math.round(entry.usage.inputTokens));
            const outputTokens = Math.max(0, Math.round(entry.usage.outputTokens));
            const cachedTokens = Math.max(0, Math.min(promptTokens, Math.round(entry.usage.cachedInputTokens)));
            if (promptTokens === 0 && outputTokens === 0) return;
            const encodedAccount = entry.accountId ? encodeURIComponent(entry.accountId) : "";
            this.store.recordUsage({
              key: `orch-direct:${encodedAccount}:${randomUUID()}`,
              sessionId: thread.sessionId,
              turnId: null,
              modelId: entry.modelId,
              providerId: entry.providerId,
              promptTokens,
              outputTokens,
              inputTokens: Math.max(0, promptTokens - cachedTokens),
              cachedTokens,
              cacheReadTokens: cachedTokens,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              durationMs: entry.durationMs,
              at: new Date().toISOString(),
              atSource: "live",
            });
          },
          log: (message) => this.log(message),
        }),
      broadcast: (run) => this.emit("ancilla", { type: "orchestrator-run", sessionId: run.sessionId, run }),
      writeSynthesis: (thread, record, synthesis) => this.writeOrchestratorSynthesis(thread, record, synthesis),
      log: (message) => this.log(message),
    });
  }

  /**
   * The assistant's memory lives in `assistant.db` beside the conversation database, so it can be exported, rolled back
   * or removed on its own. The file is made the first time something is written to it: until then there is nothing on
   * disk and nothing running, and looking at the page creates nothing. It is optional: one that cannot be opened is
   * reported where the user looks (its page) and logged, and every turn goes on without notes. A failed open is not
   * tried again for a while, so a locked or damaged file is not hit on every message.
   */
  private dagHandlersFor(): DagAdapterHandlers {
    const makeSurfaceGate = (allowSites: boolean): SurfaceGate => ({
      request: async (targetUrl) => {
        const origin = originOf(targetUrl);
        if (!origin) return false;
        if (this.browseGate().isAllowedNow(origin)) return true;
        return allowSites && !isRestrictedAssistantUrl(targetUrl);
      },
      settled: async () => undefined,
      confirm: async () => allowSites,
      endApproval: () => undefined,
    });
    return {
      connectorRead: async (connector, prompt, spec) => {
        const { registry } = this.connectorsFor();
        const ready = registry.ready(connector);
        if (!ready.ok) {
          throw new Error(ready.reason ?? `Connector '${connector}' is not ready.`);
        }
        const chosen = this.voiceFor().browseBrain();
        if (chosen.problem) throw new Error(chosen.problem);
        const session = await registry.open(connector, { task: null, trigger: "person", goal: prompt });
        try {
          const outcome = await new ConnectorAgent(chosen.brain, session).run(prompt, {
            signal: AbortSignal.timeout(120_000),
            task: null,
            log: (line) => this.log(line),
          });
          if (!outcome.ok) {
            throw new Error(outcome.reason || `Connector read failed on '${connector}'.`);
          }
          return { answer: outcome.answer, tools: outcome.tools, connector, spec };
        } finally {
          await session.close().catch(() => undefined);
        }
      },
      connectorWrite: async (connector, args, approvalHash) => {
        const { registry } = this.connectorsFor();
        const ready = registry.ready(connector);
        if (!ready.ok) {
          throw new Error(ready.reason ?? `Connector '${connector}' is not ready.`);
        }
        const chosen = this.voiceFor().browseBrain();
        if (chosen.problem) throw new Error(chosen.problem);
        const goal =
          typeof args["prompt"] === "string" && args["prompt"].trim()
            ? args["prompt"].trim()
            : `Execute approved action on ${connector}: ${JSON.stringify(args).slice(0, 400)}`;
        const session = await registry.open(connector, { task: null, trigger: "person", goal });
        try {
          const outcome = await new ConnectorAgent(chosen.brain, session).run(goal, {
            signal: AbortSignal.timeout(120_000),
            task: null,
            log: (line) => this.log(line),
          });
          if (!outcome.ok) {
            throw new Error(outcome.reason || `Connector write failed on '${connector}'.`);
          }
          return { ok: true, approvalHash, answer: outcome.answer, tools: outcome.tools };
        } finally {
          await session.close().catch(() => undefined);
        }
      },
      browserExtract: async (url, prompt) => {
        const chosen = this.voiceFor().browseBrain();
        if (chosen.problem) throw new Error(chosen.problem);
        const browser = this.browserFor();
        const status = await browser.status();
        if (!status.available) {
          throw new Error(status.reason ?? "No browser is available.");
        }
        const surface = new ServiceSurface(browser, makeSurfaceGate(false));
        try {
          const goal = url ? `Open ${url} and extract: ${prompt}` : prompt;
          const outcome = await new BrowseAgent(chosen.brain, surface).run(goal, null, {
            signal: AbortSignal.timeout(120_000),
            log: (line) => this.log(line),
          });
          if (!outcome.ok) {
            throw new Error(outcome.reason || "Browser extraction failed.");
          }
          return { answer: outcome.answer, pages: outcome.pages };
        } finally {
          await surface.close().catch(() => undefined);
        }
      },
      browserAct: async (url, action, approvalHash) => {
        const chosen = this.voiceFor().browseBrain();
        if (chosen.problem) throw new Error(chosen.problem);
        const browser = this.browserFor();
        const status = await browser.status();
        if (!status.available) {
          throw new Error(status.reason ?? "No browser is available.");
        }
        const surface = new ServiceSurface(browser, makeSurfaceGate(true));
        try {
          const goal =
            typeof action["prompt"] === "string" && action["prompt"].trim()
              ? action["prompt"].trim()
              : `Perform approved action on ${url || "page"}: ${JSON.stringify(action).slice(0, 400)}`;
          const outcome = await new BrowseAgent(chosen.brain, surface).run(goal, null, {
            signal: AbortSignal.timeout(120_000),
            log: (line) => this.log(line),
          });
          if (!outcome.ok) {
            throw new Error(outcome.reason || "Browser action failed.");
          }
          return { ok: true, approvalHash, answer: outcome.answer, pages: outcome.pages };
        } finally {
          await surface.close().catch(() => undefined);
        }
      },
      verifyCommand: async (program, args) => {
        const valid = validateVerifyCommandSpec({ program, args });
        const projects = this.store.listProjects();
        const rawCwd = projects[0]?.cwd;
        const cwd = rawCwd ? await this.workspaceRootFor(normalizeCwd(rawCwd)).catch(() => process.cwd()) : process.cwd();
        return runVerifyExec(valid.program, valid.args, cwd);
      },
      deepResearch: async (question, resumeRunId) => {
        if (resumeRunId) {
          const existingRun = this.store.getResearchRun(resumeRunId);
          if (!existingRun) {
            throw new Error(`Unknown research run '${resumeRunId}'.`);
          }
          const thread = this.researchThreadFor(existingRun.sessionId);
          if (!thread) {
            throw new Error(`Session '${existingRun.sessionId}' for research run '${resumeRunId}' no longer exists.`);
          }
          const resumed = this.researchJobs.resume(existingRun, thread);
          return { runId: resumed.runId, status: resumed.status, reportPath: resumed.reportPath };
        }
        let targetSession: SessionRecord | null = null;
        for (const proj of this.store.listProjects()) {
          const sessions = this.store.listSessionsByProject(proj.id);
          if (sessions.length > 0) {
            targetSession = sessions[0]!;
            break;
          }
        }
        if (!targetSession) {
          throw new Error("No active project session available for deep_research DAG step.");
        }
        const thread = this.researchThreadFor(targetSession.id);
        if (!thread) {
          throw new Error("Unable to resolve thread for deep_research DAG step.");
        }
        const settings = this.store.getResearchSettings();
        const config = resolveResearchConfig(null, settings.config);
        const record = this.store.createResearchRun({
          id: uuidv7(),
          sessionId: targetSession.id,
          commandId: `dag_${uuidv7()}`,
          question,
          config,
          createdAt: nowIso(),
        });
        const started = this.researchJobs.start(record, thread);
        return { runId: started.runId, status: started.status, reportPath: started.reportPath };
      },
    };
  }

  private assistantFor(create: boolean): AssistantService | null {
    if (this.assistant) {
      return this.assistant;
    }
    if (this.closed || this.storeClosed || !this.assistantReady) {
      return null;
    }
    const now = Date.now();
    if (this.assistantUnavailable !== null && now - this.assistantFailedAt < ASSISTANT_RETRY_MS) {
      return null;
    }
    if (!create && this.options.dataDir !== ":memory:" && !existsSync(join(this.options.dataDir, ASSISTANT_DB_FILE))) {
      return null;
    }
    try {
      this.assistant = AssistantService.open(this.options.dataDir, {
        log: (line) => this.log(line),
        masterKey: this.masterKey,
        emit: (event) => {
          this.emit("ancilla", event);
          // A call that is open hears of a task that changed, to say so when there is a lull.
          if (event.reason === "task" && event.taskId) {
            this.voiceService?.hub.emit({ taskId: event.taskId });
            if (this.authorizationHub?.get(`task_${event.taskId}`)) {
              const task = this.assistant?.tasks.get(event.taskId);
              if (!task || !awaitsApproval(task)) {
                this.authorizationHub.cancel(`task_${event.taskId}`);
              }
            }
          }
        },
        offsetMinutes: () => -new Date().getTimezoneOffset(),
        host: this.assistantHost(),
        browse: this.browseRunnerFor(),
        connector: this.connectorRunnerFor(),
        fallbackRead: this.fallbackReadFor(),
        fallbackWrite: this.fallbackWriteFor(),
        dagHandlers: this.dagHandlersFor(),
        isPreAuthorized: () => {
          try {
            return this.store.getYoloSettings().enabled;
          } catch {
            return false;
          }
        },
      });
      this.assistantUnavailable = null;
      // Settles what a restart left in the air and starts looking for work; it never fails the request that opened it.
      void this.assistant.start().then((summary) => {
        if (summary && (summary.reconciled > 0 || summary.resumed > 0 || summary.blocked > 0)) {
          this.log(`assistant tasks after a restart: ${summary.reconciled} reconciled, ${summary.resumed} picked up again, ${summary.blocked} waiting on the user`);
        }
      });
    } catch (error) {
      this.assistant = null;
      this.assistantUnavailable = error instanceof Error ? error.message : String(error);
      this.assistantFailedAt = now;
      this.log(`the assistant could not be opened, so turns go without notes: ${this.assistantUnavailable}`);
    }
    return this.assistant;
  }

  /**
   * Muse has the prompt. From here nothing may fail the caller: an error now would tell it that a prompt Muse accepted
   * was not sent, and sending it again would put it in the thread twice. What Ancilla keeps beside the turn is best
   * effort, and a failure is logged. Shared by a person's send and by a task's.
   */
  private afterTurnAccepted(
    sessionId: string,
    managed: ManagedHost,
    ack: Awaited<ReturnType<SessionManager["sendTurn"]>>,
    live: LiveState,
    sentAtRevision: number,
  ): void {
    try {
      // A host that took the turn has the session loaded.
      if (this.hosts.get(managed.key) === managed) {
        this.sessionHosts.set(sessionId, managed.key);
      }
      // Only a turn that has started is registered: a queued or a steered prompt has no turn of its own to run yet.
      if (ack.disposition === "started" && ack.turnId) {
        this.recordTurnStart(sessionId, ack.turnId);
      }
      if (live.activityRevision === sentAtRevision && ack.disposition === "started" && ack.turnId) {
        live.activityRevision += 1;
        live.activeTurnId = ack.turnId;
        live.turnStartedAt = nowIso();
        live.turnHost = managed.key;
        live.lastTerminal = null;
        live.lastError = null;
        this.emitStatus(sessionId);
      }
    } catch (error) {
      this.log(`turn ${ack.turnId ?? "?"} of ${sessionId} was accepted, but its live state could not be updated: ${errorInfo(error).message}`);
    }
  }

  private setFocusedUiContext(update: UiContextUpdate): void {
    this.focusedUiContext = {
      sessionId: update.sessionId,
      projectCwd: update.project !== undefined ? update.project : this.focusedUiContext.projectCwd,
      route: update.route !== undefined ? update.route : this.focusedUiContext.route,
      updatedAt: Date.now(),
    };
  }

  private projectDisplayName(cwd: string, displayName?: string | null): string {
    return (displayName && displayName.trim()) || cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
  }

  private summarizeLiveActivity(live: LiveState | undefined): string | null {
    if (!live) return null;
    if (live.pendingApprovals.size > 0) {
      const first = [...live.pendingApprovalDetails.values()][0];
      const toolName = str(first?.["toolName"]) ?? str(first?.["tool"]) ?? "tool action";
      return `waiting for approval (${toolName})`;
    }
    if (live.pendingInputs.size > 0) {
      const first = [...live.pendingInputDetails.values()][0];
      const q = str(first?.["prompt"]) ?? str(first?.["question"]) ?? "user input";
      return `waiting for input (${q.slice(0, 60)})`;
    }
    if (live.activeTurnId) {
      const parts: string[] = [];
      const startedMs = live.turnStartedAt ? Date.parse(live.turnStartedAt) : NaN;
      if (Number.isFinite(startedMs)) {
        const secs = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
        parts.push(secs < 90 ? `working ${secs}s` : `working ${Math.round(secs / 60)}m`);
      }
      const turnItems = [...live.liveItems.values()].filter(
        (it) => !live.activeTurnId || !it.turnId || it.turnId === live.activeTurnId,
      );
      const completedTools = Math.max(
        live.completedToolCalls,
        turnItems.filter((it) => (it.kind === "toolCall" || it.kind === "userShell") && it.status === "completed").length,
      );
      if (completedTools > 0) parts.push(`${completedTools} tool${completedTools === 1 ? "" : "s"} done`);
      const activeTool = [...turnItems].reverse().find(
        (it) => (it.kind === "toolCall" || it.kind === "userShell") && it.status === "inProgress",
      );
      const activeReply = [...turnItems].reverse().find((it) => it.kind === "agentMessage" && it.status === "inProgress" && it.text?.trim());
      const activeReasoning = [...turnItems].reverse().find((it) => it.kind === "reasoning" && it.status === "inProgress");
      if (activeTool) {
        const cmd = activeTool.commandText || activeTool.args || "";
        parts.push(`running ${activeTool.tool ?? "tool"}${cmd ? ` (${cmd.replace(/\s+/g, " ").trim().slice(0, 50)})` : ""}`);
      } else if (activeReply?.text) {
        parts.push(`drafting reply: "${activeReply.text.replace(/\s+/g, " ").trim().slice(-60)}"`);
      } else if (activeReasoning) {
        const tail = activeReasoning.text?.replace(/\s+/g, " ").trim().slice(-60);
        parts.push(tail ? `thinking: "${tail}"` : "thinking");
      } else if (parts.length === 0) {
        parts.push("active turn in progress");
      }
      return parts.join(", ");
    }
    if (live.lastTerminal === "failed" && live.lastError) {
      return `last turn failed: ${live.lastError.replace(/\s+/g, " ").trim().slice(0, 90)}`;
    }
    return null;
  }

  private buildHarnessThreads(focusedSessionIdOverride?: string | null): HarnessThread[] {
    const effectiveFocusedId =
      focusedSessionIdOverride !== undefined ? focusedSessionIdOverride : this.focusedUiContext.sessionId;
    const taskBySession = new Map<string, string>();
    try {
      const asst = this.assistantFor(false);
      if (asst) {
        for (const t of asst.tasks.list("all", 60)) {
          if (t.sessionId) taskBySession.set(t.sessionId, t.id);
        }
      }
    } catch {
      /* optional */
    }
    return this.store
      .listFolders({ includeGeneral: true })
      .flatMap((project) =>
        this.store.listSessionsByProject(project.id).map((record) => ({
          record,
          project: project.cwd ? this.projectDisplayName(project.cwd, project.displayName) : "General",
        })),
      )
      .filter(({ record }) => record.origin !== "research-worker" && record.origin !== "orchestrator-worker")
      .map(({ record, project }): HarnessThread => {
        const live = this.live.get(record.id);
        const waiting = Boolean(live && (live.pendingApprovals.size > 0 || live.pendingInputs.size > 0));
        const state: HarnessThread["state"] = waiting ? "waiting" : live?.activeTurnId ? "running" : "idle";
        const storedAt = Date.parse(record.activityAt) || 0;
        const activityAt = Math.max(storedAt, live?.lastEventAt ?? 0);
        const parsedTurnStart = live?.turnStartedAt ? Date.parse(live.turnStartedAt) : NaN;
        const liveSummary = this.summarizeLiveActivity(live);
        const linkedTaskId = taskBySession.get(record.id) ?? null;
        return {
          id: record.id,
          title: record.title,
          project,
          state,
          activityAt,
          modelId: record.modelId ?? record.chosenModelId ?? null,
          providerId: record.providerId ?? null,
          isFocused: effectiveFocusedId !== null && effectiveFocusedId === record.id,
          activeTurnId: live?.activeTurnId ?? null,
          turnStartedAt: Number.isFinite(parsedTurnStart) ? parsedTurnStart : null,
          pendingApprovals: live?.pendingApprovals.size ?? 0,
          pendingInputs: live?.pendingInputs.size ?? 0,
          lastTerminal: live?.lastTerminal ?? null,
          lastError: live?.lastError ?? null,
          ...(liveSummary ? { liveSummary } : {}),
          ...(linkedTaskId ? { linkedTaskId } : {}),
        };
      })
      .sort((a, b) => b.activityAt - a.activityAt)
      .slice(0, 200);
  }

  private extractLiveItemFromRaw(item: Record<string, unknown>, fallbackTurnId: string | null, isCompleted: boolean): LiveItemSummary | null {
    const itemId = str(item["itemId"]);
    if (!itemId) return null;
    const kind = str(item["kind"]) ?? "unknown";
    const status = str(item["status"]) ?? (isCompleted ? "completed" : "inProgress");
    const turnId = str(item["turnId"]) ?? fallbackTurnId;
    const tool = str(item["tool"]) ?? (kind === "userShell" ? "shell" : undefined);
    const commandText = str(item["commandText"]) ?? undefined;
    const rawArgs = item["args"];
    const args =
      typeof rawArgs === "string"
        ? rawArgs.slice(0, 300)
        : rawArgs !== undefined && rawArgs !== null
          ? JSON.stringify(rawArgs).slice(0, 300)
          : undefined;
    let text: string | undefined;
    if (kind === "userMessage" || kind === "agentMessage") {
      text = str(item["displayText"]) ?? str(item["text"]) ?? undefined;
    } else if (kind === "reasoning") {
      if (Array.isArray(item["summary"])) {
        const joined = (item["summary"] as unknown[]).filter((s): s is string => typeof s === "string" && s.trim() !== "").join("\n");
        if (joined) text = joined;
      }
      if (!text) text = str(item["text"]) ?? undefined;
    } else {
      text = str(item["fallbackText"]) ?? str(item["text"]) ?? undefined;
    }
    const rawOut = str(item["visibleOutput"]) ?? str(item["output"]);
    const outputSnippet = rawOut ? (rawOut.length > 800 ? rawOut.slice(-800) : rawOut) : undefined;
    const exitCode = typeof item["exitCode"] === "number" ? item["exitCode"] : null;
    const failureReason = str(item["failureReason"]) ?? undefined;
    return {
      itemId,
      turnId,
      kind,
      status,
      ...(tool ? { tool } : {}),
      ...(commandText ? { commandText } : {}),
      ...(args ? { args } : {}),
      ...(text !== undefined ? { text: text.length > 4000 ? text.slice(-4000) : text } : {}),
      ...(outputSnippet !== undefined ? { outputSnippet } : {}),
      ...(exitCode !== null ? { exitCode } : {}),
      ...(failureReason ? { failureReason } : {}),
      updatedAt: Date.now(),
    };
  }

  private trimLiveItems(liveItems: Map<string, LiveItemSummary>): void {
    const maxItems = 120;
    while (liveItems.size > maxItems) {
      let evictKey: string | null = null;
      // Prefer evicting oldest completed tool/reasoning items first so user prompts, assistant replies,
      // and in-progress items remain available even during long 40+ tool-call turns.
      for (const [key, item] of liveItems) {
        if (item.status !== "inProgress" && item.kind !== "userMessage" && item.kind !== "agentMessage") {
          evictKey = key;
          break;
        }
      }
      if (!evictKey) {
        for (const [key, item] of liveItems) {
          if (item.status !== "inProgress") {
            evictKey = key;
            break;
          }
        }
      }
      if (!evictKey) {
        evictKey = liveItems.keys().next().value ?? null;
      }
      if (!evictKey) break;
      liveItems.delete(evictKey);
    }
  }

  private recordLiveItem(liveSession: LiveState, rawItem: Record<string, unknown>, isCompleted: boolean): void {
    const parsed = this.extractLiveItemFromRaw(rawItem, liveSession.activeTurnId, isCompleted);
    if (!parsed) return;
    const prev = liveSession.liveItems.get(parsed.itemId);
    const isTool = parsed.kind === "toolCall" || parsed.kind === "userShell";
    if (isTool && liveSession.activeTurnId && parsed.turnId === liveSession.activeTurnId) {
      if (parsed.status === "completed" && prev?.status !== "completed") {
        liveSession.completedToolCalls += 1;
      } else if (parsed.status === "failed" && prev?.status !== "failed") {
        liveSession.failedToolCalls += 1;
      }
    }
    const merged: LiveItemSummary = {
      ...(prev ?? {}),
      ...parsed,
      ...(parsed.text === undefined && prev?.text !== undefined ? { text: prev.text } : {}),
      ...(parsed.outputSnippet === undefined && prev?.outputSnippet !== undefined ? { outputSnippet: prev.outputSnippet } : {}),
      ...(parsed.commandText === undefined && prev?.commandText !== undefined ? { commandText: prev.commandText } : {}),
      ...(parsed.args === undefined && prev?.args !== undefined ? { args: prev.args } : {}),
      ...(parsed.tool === undefined && prev?.tool !== undefined ? { tool: prev.tool } : {}),
    };
    liveSession.liveItems.set(parsed.itemId, merged);
    this.trimLiveItems(liveSession.liveItems);
  }

  private applyLiveItemDelta(liveSession: LiveState, payload: Record<string, unknown>): void {
    const itemId = str(payload["itemId"]);
    const delta = typeof payload["delta"] === "string" ? payload["delta"] : "";
    if (!itemId || !delta) return;
    const field = str(payload["field"]) ?? "text";
    const prior = liveSession.liveItems.get(itemId);
    if (prior && prior.status !== "inProgress") return;
    const existing: LiveItemSummary = prior ?? {
      itemId,
      turnId: str(payload["turnId"]) ?? liveSession.activeTurnId,
      kind: field.startsWith("summary") ? "reasoning" : field === "output" || field === "visibleOutput" ? "toolCall" : "agentMessage",
      status: "inProgress",
      updatedAt: Date.now(),
    };
    if (field === "text" || field.startsWith("summary")) {
      const combined = `${existing.text ?? ""}${delta}`;
      existing.text = combined.length > 4000 ? combined.slice(-4000) : combined;
    } else if (field === "output" || field === "visibleOutput") {
      const combined = `${existing.outputSnippet ?? ""}${delta}`;
      existing.outputSnippet = combined.length > 800 ? combined.slice(-800) : combined;
    }
    existing.updatedAt = Date.now();
    liveSession.liveItems.set(itemId, existing);
    this.trimLiveItems(liveSession.liveItems);
  }

  private async inspectHarnessThread(
    threadId: string,
    msgLimit: number,
    focusedSessionIdOverride?: string | null,
  ): Promise<HarnessThreadDetail | null> {
    const found = this.store.findSession(threadId);
    if (!found) return null;
    const folder = this.store.listFolders({ includeGeneral: true }).find((p) => p.id === found.session.projectId);
    const projectName = found.cwd ? this.projectDisplayName(found.cwd, folder?.displayName) : "General";
    const live = this.live.get(threadId);
    const waiting = Boolean(live && (live.pendingApprovals.size > 0 || live.pendingInputs.size > 0));
    let activeTurnId = live?.activeTurnId ?? null;
    let modelId = found.session.modelId ?? found.session.chosenModelId ?? null;
    const providerId = found.session.providerId ?? null;

    const merged = new Map<string, LiveItemSummary>();
    const pendingPrompts: string[] = [];
    let source: "live" | "persisted" = live?.activeTurnId || (live?.liveItems.size ?? 0) > 0 ? "live" : "persisted";

    const normalizedProvider = this.normalizeProviderId(found.session.providerId);
    const boundKey = this.sessionHosts.get(threadId);
    const boundHost = boundKey ? this.hosts.get(boundKey) ?? null : null;
    const raceWithTimeout = async <T>(promise: Promise<T>, ms: number): Promise<T | null> => {
      // Prevent late unhandledRejection if the timeout wins the race before `promise` rejects.
      promise.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          promise,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), ms);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      let host = boundHost;
      if (!host) {
        let canStartHost = true;
        if (normalizedProvider === "muse" && !this.hasCustomHostFactory) {
          const env = await this.environment(false).catch(() => null);
          if (env && !env.museFound) {
            canStartHost = false;
          }
        }
        if (canStartHost) {
          host = await raceWithTimeout(
            this.hostFor(found.cwd, found.session.accountId ?? null, normalizedProvider),
            4000,
          );
        }
      }
      if (host) {
        const rawPayload = await raceWithTimeout(host.manager.readSession(threadId, false), 4000);
        const payloadRec = asRecord(rawPayload);
        const sessionMeta = asRecord(payloadRec?.["session"]);
        if (sessionMeta) {
          const liveModel = str(sessionMeta["modelId"]);
          if (liveModel) modelId = liveModel;
          const liveTurn = str(sessionMeta["activeTurnId"]);
          if (liveTurn && !activeTurnId) activeTurnId = liveTurn;
        }
        if (boundHost && payloadRec) source = "live";
        for (const ev of eventsFromHistory(rawPayload)) {
          const item = asRecord(ev.params["item"]);
          if (!item) continue;
          const parsed = this.extractLiveItemFromRaw(item, activeTurnId, item["status"] !== "inProgress");
          if (parsed) merged.set(parsed.itemId, parsed);
        }
        if (Array.isArray(payloadRec?.["pendingRequests"])) {
          for (const req of payloadRec["pendingRequests"] as unknown[]) {
            const rec = asRecord(req);
            if (!rec) continue;
            const tool = str(rec["toolName"]) ?? str(rec["tool"]);
            const prompt = str(rec["prompt"]) ?? str(rec["question"]) ?? str(rec["commandText"]) ?? str(rec["reason"]);
            if (tool || prompt) {
              pendingPrompts.push([tool ? `approval: ${tool}` : "input", prompt ? prompt.slice(0, 140) : ""].filter(Boolean).join(" — "));
            }
          }
        }
      }
    } catch {
      /* Fall back cleanly to live in-memory state + persisted session metadata */
    }

    if (live) {
      for (const [id, liveItem] of live.liveItems) {
        const prev = merged.get(id);
        if (!prev) {
          merged.set(id, liveItem);
        } else {
          const preferLive = liveItem.status === "inProgress" || prev.status === "inProgress" || (liveItem.text?.length ?? 0) >= (prev.text?.length ?? 0);
          merged.set(id, {
            ...prev,
            ...(preferLive ? liveItem : {}),
            text: (liveItem.text?.length ?? 0) >= (prev.text?.length ?? 0) ? liveItem.text : prev.text,
            outputSnippet: (liveItem.outputSnippet?.length ?? 0) >= (prev.outputSnippet?.length ?? 0) ? liveItem.outputSnippet : prev.outputSnippet,
            status: liveItem.status !== "inProgress" ? liveItem.status : prev.status === "inProgress" ? "inProgress" : prev.status,
          });
        }
      }
      if (pendingPrompts.length === 0) {
        for (const detail of live.pendingApprovalDetails.values()) {
          const tool = str(detail["toolName"]) ?? str(detail["tool"]) ?? "tool action";
          const cmd = str(detail["commandText"]) ?? str(detail["reason"]) ?? "";
          pendingPrompts.push(`approval: ${tool}${cmd ? ` (${cmd.slice(0, 120)})` : ""}`);
        }
        for (const detail of live.pendingInputDetails.values()) {
          const q = str(detail["prompt"]) ?? str(detail["question"]) ?? "waiting for user answer";
          pendingPrompts.push(`question: ${q.slice(0, 140)}`);
        }
      }
    }

    const allItems = [...merged.values()];
    const messages: HarnessMessage[] = [];
    let inProgressText: string | null = null;
    for (const it of allItems) {
      if (it.kind === "userMessage" && it.text?.trim()) {
        messages.push({ role: "user", text: it.text });
      } else if (it.kind === "agentMessage" && it.text?.trim()) {
        if (it.status === "inProgress") {
          inProgressText = it.text.slice(-600);
        } else {
          messages.push({ role: "assistant", text: it.text });
        }
      }
    }

    const activeTurnItems = activeTurnId ? allItems.filter((it) => it.turnId === activeTurnId || it.status === "inProgress") : allItems;
    const toolPool = (activeTurnId ? activeTurnItems : allItems).filter((it) => it.kind === "toolCall" || it.kind === "userShell");
    const fallbackToolPool = toolPool.length > 0 ? toolPool : allItems.filter((it) => it.kind === "toolCall" || it.kind === "userShell");
    const completedToolCount = Math.max(
      toolPool.filter((it) => it.status === "completed").length,
      activeTurnId ? (live?.completedToolCalls ?? 0) : 0,
    );
    const failedToolCount = Math.max(
      toolPool.filter((it) => it.status === "failed").length,
      activeTurnId ? (live?.failedToolCalls ?? 0) : 0,
    );
    const normalizeToolStatus = (s: string): HarnessToolCallSnapshot["status"] =>
      s === "inProgress" || s === "completed" || s === "failed" || s === "cancelled" ? s : "completed";
    const recentTools: HarnessToolCallSnapshot[] = fallbackToolPool.slice(-8).map((it) => ({
      tool: it.tool ?? (it.kind === "userShell" ? "shell" : "tool"),
      status: normalizeToolStatus(it.status),
      command: it.commandText ?? it.args ?? null,
      outputSnippet: it.outputSnippet ?? it.failureReason ?? null,
      exitCode: it.exitCode ?? null,
    }));

    const reasoningPool = (activeTurnId ? activeTurnItems : allItems).filter((it) => it.kind === "reasoning" && it.text?.trim());
    const fallbackReasoning = reasoningPool.length > 0 ? reasoningPool : allItems.filter((it) => it.kind === "reasoning" && it.text?.trim());
    const latestReasoningRaw = fallbackReasoning[fallbackReasoning.length - 1]?.text?.trim() ?? null;
    const latestReasoning = latestReasoningRaw ? latestReasoningRaw.slice(-600) : null;

    const orchRuns: HarnessOrchestratorRunSummary[] = [];
    try {
      for (const r of this.store.listOrchestratorRuns(threadId).slice(-3)) {
        const v = this.orchestratorJobs.view(r);
        orchRuns.push({
          id: r.id,
          project: projectName,
          prompt: r.prompt,
          status: v.status,
          wave: v.wave,
          maxWaves: v.maxWaves,
          failure: v.failure,
          updatedAt: Date.parse(v.endedAt ?? v.startedAt ?? v.createdAt) || Date.now(),
        });
      }
    } catch {
      /* optional */
    }

    const storedAt = Date.parse(found.session.activityAt) || 0;
    const activityAt = Math.max(storedAt, live?.lastEventAt ?? 0);
    const parsedTurnStart = live?.turnStartedAt ? Date.parse(live.turnStartedAt) : NaN;
    const state: HarnessThread["state"] = waiting ? "waiting" : activeTurnId ? "running" : "idle";
    const effectiveFocusedId =
      focusedSessionIdOverride !== undefined ? focusedSessionIdOverride : this.focusedUiContext.sessionId;
    const thread: HarnessThread = {
      id: found.session.id,
      title: found.session.title,
      project: projectName,
      state,
      activityAt,
      modelId,
      providerId,
      isFocused: effectiveFocusedId !== null && effectiveFocusedId === found.session.id,
      activeTurnId,
      turnStartedAt: Number.isFinite(parsedTurnStart) ? parsedTurnStart : null,
      pendingApprovals: live?.pendingApprovals.size ?? 0,
      pendingInputs: live?.pendingInputs.size ?? 0,
      lastTerminal: live?.lastTerminal ?? null,
      lastError: live?.lastError ?? null,
      liveSummary: this.summarizeLiveActivity(live),
    };

    return {
      thread,
      messages: messages.slice(-msgLimit),
      ...(inProgressText ? { inProgressText } : {}),
      ...(latestReasoning ? { latestReasoning } : {}),
      completedToolCount,
      failedToolCount,
      recentTools,
      ...(pendingPrompts.length > 0 ? { pendingPrompts } : {}),
      ...(orchRuns.length > 0 ? { orchestratorRuns: orchRuns } : {}),
      source,
      observedAt: Date.now(),
    };
  }

  /** What the call may look at of the harness: read only, folders shown as project names. */
  private harnessReader(): HarnessReader {
    const nameOf = (cwd: string, displayName?: string | null): string => this.projectDisplayName(cwd, displayName);
    const usageOf = (usage: SubscriptionUsage | null): HarnessUsage | null =>
      usage ? { tier: usage.tier, windowPercent: usage.window.usedPercent, weeklyPercent: usage.weekly.usedPercent, weeklyResetsAt: usage.weekly.resetsAtMs } : null;
    return {
      threads: (): HarnessThread[] => this.buildHarnessThreads(),
      messages: async (threadId, count): Promise<HarnessMessage[]> => {
        const detail = await this.inspectHarnessThread(threadId, count);
        if (!detail) return [];
        if (detail.inProgressText) {
          return [...detail.messages, { role: "assistant" as const, text: detail.inProgressText }].slice(-count);
        }
        return detail.messages;
      },
      inspectThread: (threadId, count): Promise<HarnessThreadDetail | null> => this.inspectHarnessThread(threadId, count),
      focusedThreadId: () => this.focusedUiContext.sessionId,
      cachedUsage: () => usageOf(this.defaultPlanUsage),
      usage: async () => usageOf((await this.readPlanUsage()).usage),
      projects: () =>
        this.store.listFolders().map((p) => ({
          name: nameOf(p.cwd, p.displayName),
          threads: this.store.listSessionsByProject(p.id).length,
        })),
      currentProject: () => {
        const cwd = this.focusedUiContext.projectCwd;
        if (!cwd) return null;
        const folder = this.store.listFolders({ includeGeneral: true }).find((p) => p.cwd === cwd);
        return folder ? nameOf(folder.cwd, folder.displayName) : nameOf(cwd);
      },
      orchestratorRuns: (): HarnessOrchestratorRunSummary[] => {
        try {
          const runs = this.store.listRecentOrchestratorRuns(12);
          return runs.map((r) => {
            const found = this.store.findSession(r.sessionId);
            const proj = found?.cwd
              ? this.store.listFolders({ includeGeneral: true }).find((p) => p.cwd === found.cwd)
              : null;
            const projName = found?.cwd ? nameOf(found.cwd, proj?.displayName) : "General";
            const view = this.orchestratorJobs.view(r);
            return {
              id: r.id,
              project: projName,
              prompt: r.prompt,
              status: view.status,
              wave: view.wave,
              maxWaves: view.maxWaves,
              failure: view.failure,
              updatedAt: Date.parse(view.endedAt ?? view.startedAt ?? view.createdAt) || Date.now(),
            };
          });
        } catch {
          return [];
        }
      },
    };
  }

  get machineControlService(): MachineControlService {
    return this.machineControlFor();
  }

  get machineSafety(): MachineSafetyGate {
    return this.machineControlFor().safety;
  }

  private attachMachineControl(svc: MachineControlService): MachineControlService {
    this.machineControl = svc;
    this.machineStopUnsub?.();
    this.machineStopUnsub = svc.getEmergencyStopController().subscribe((ev) => {
      if (ev.type === "emergency_triggered") {
        this.emit("ancilla", {
          type: "machine-emergency-stop",
          halted: true,
          emergencyStopped: true,
          state: svc.getEmergencyStopController().getState(),
          event: ev,
          at: ev.timestampMs,
        });
      } else if (ev.type === "emergency_reset") {
        this.emit("ancilla", {
          type: "machine-emergency-stop",
          halted: false,
          emergencyStopped: false,
          state: svc.getEmergencyStopController().getState(),
          event: ev,
          at: ev.timestampMs,
        });
      } else {
        this.emit("ancilla", {
          type: "machine-safety-event",
          event: ev,
          at: ev.timestampMs,
        });
      }
    });
    return svc;
  }

  private machineControlFor(): MachineControlService {
    if (this.machineControl) {
      return this.machineControl;
    }
    const validKinds = new Set<MachineBackendKind>(["auto", "linux", "macos", "windows", "mock"]);
    let directBackend: MachineBackend | undefined;
    let resolvedKind: MachineBackendKind = "auto";
    if (this.machineBackendOption && typeof this.machineBackendOption === "object") {
      directBackend = this.machineBackendOption;
    } else if (typeof this.machineBackendOption === "string" && validKinds.has(this.machineBackendOption)) {
      resolvedKind = this.machineBackendOption;
    } else {
      const envKind = process.env["ANCILLA_MACHINE_BACKEND"]?.trim().toLowerCase() as MachineBackendKind | undefined;
      if (envKind && validKinds.has(envKind)) {
        resolvedKind = envKind;
      }
    }
    const enableEscapeMonitor =
      this.machineEscapeMonitorOption === true ||
      (this.machineEscapeMonitorOption !== false &&
        !this.options.cloudMode &&
        process.platform === "linux" &&
        resolvedKind !== "mock" &&
        directBackend?.name !== "mock" &&
        !this.hasCustomHostFactory &&
        this.options.dataDir !== ":memory:" &&
        Boolean(process.env["DISPLAY"]));

    const svc = new MachineControlService({
      ...(directBackend
        ? { backend: directBackend }
        : {
            backendOptions: {
              ...(this.machineBackendOptions ?? {}),
              kind: resolvedKind,
              platform: this.machineBackendOptions?.platform ?? process.platform,
            },
          }),
      platform: process.platform,
      enableEscapeMonitor,
      terminal: this.terminalSessions,
      fs: createNodeFsDelegate({ workspaceRoots: this.options.workspaceRoots }),
      browser: this.browserAutomationBridge(),
    });
    return this.attachMachineControl(svc);
  }

  private emitAppControl(control: AppUiControlEvent): void {
    this.emit("ancilla", { type: "app-control", control });
  }

  private browserAutomationBridge(): BrowserAutomationBridge {
    const activeTab = async (): Promise<{ id: string; url: string; title: string }> => {
      const browser = this.browserFor();
      const tabs = await browser.listTabs();
      const preferred = tabs.find((t) => t.context === "assistant") ?? tabs[0];
      if (preferred) return { id: preferred.id, url: preferred.url, title: preferred.title };
      const opened = await browser.openTab("assistant", "about:blank");
      return { id: opened.id, url: opened.url, title: opened.title };
    };
    return {
      available: () => this.browseRunnerFor().available(),
      open: async (url) => {
        const tab = await this.openAncillaTabFor(url);
        const browser = this.browserFor();
        await browser.waitLoaded(tab.id, 4000).catch(() => undefined);
        const snap = await browser.snapshot(tab.id, { maxChars: 6000 }).catch(() => ({ text: "", refs: 0, truncated: false }));
        return { url: tab.url, title: tab.title, snapshot: snap.text };
      },
      snapshot: async () => {
        const tab = await activeTab();
        const snap = await this.browserFor().snapshot(tab.id, { maxChars: 8000 });
        return { url: tab.url, title: tab.title, snapshot: snap.text };
      },
      click: async (selector) => {
        const tab = await activeTab();
        const pos = await this.browserFor().click(tab.id, { ref: selector });
        return { ok: true, detail: `Clicked ${selector} at (${pos.x}, ${pos.y}).` };
      },
      type: async (selector, text, submit) => {
        const tab = await activeTab();
        await this.browserFor().type(tab.id, selector ? { ref: selector } : null, text, { submit: Boolean(submit) });
        return { ok: true, detail: `Typed ${text.length} chars into ${selector || "focused element"}.` };
      },
      evaluate: async (_expression) => {
        return {
          ok: false,
          value: "Arbitrary JS evaluation is disabled on the integrated browser; use browser_snapshot, browser_click, and browser_type.",
        };
      },
      screenshot: async () => {
        const tab = await activeTab();
        const buf = await this.browserFor().screenshot(tab.id, "png", 8000);
        const out = join(tmpdir(), `ancilla-browser-${Date.now()}.png`);
        await writeFile(out, buf);
        return { ok: true, path: out, detail: `Saved screenshot (${buf.length} bytes) to ${out}` };
      },
    };
  }

  /**
   * Full multi-level control bridge allowing the assistant to inspect and operate every part of Ancilla:
   * projects, threads, orchestrator runs, local GPU models, settings/YOLO, voice/persona, memory, research,
   * background tasks, and live UI navigation.
   */
  private ancillaControlBridge(): AncillaAppControlBridge {
    const projectLabel = (p: { cwd: string; displayName?: string | null }): string =>
      (p.displayName && p.displayName.trim()) || p.cwd.split(/[\\/]/).filter(Boolean).pop() || p.cwd;

    const listIndexedProjects = () =>
      this.store.listFolders().map((p) => ({
        ...p,
        name: projectLabel(p),
        displayCwd: p.cwd,
        threads: this.store.listSessionsByProject(p.id).filter((s) => s.origin !== "research-worker" && s.origin !== "orchestrator-worker").length,
      }));

    const findProject = (rawQuery?: unknown) => {
      const q = typeof rawQuery === "string" ? rawQuery.trim() : "";
      if (!q) return null;
      const all = listIndexedProjects();
      const byExactPath = all.find((p) => p.cwd === q || p.cwd.toLowerCase() === q.toLowerCase());
      if (byExactPath) return byExactPath;
      return resolveProjectFuzzy(all, q);
    };

    const resolveSessionWithFocus = (
      rawRef?: unknown,
      projectQuery?: unknown,
      focusedSessionId?: string | null,
    ):
      | { ok: true; session: SessionRecord; project: Project; projectName: string; thread: HarnessThread; alternates?: HarnessThread[] }
      | { ok: false; kind: "ambiguous" | "not_found"; text: string } => {
      const ref = typeof rawRef === "string" ? rawRef.trim() : "";
      const rawProj = typeof projectQuery === "string" ? projectQuery.trim() : "";
      const proj = rawProj ? findProject(rawProj) : null;
      const effectiveFocus = focusedSessionId !== undefined ? focusedSessionId : this.focusedUiContext.sessionId;
      const threads = this.buildHarnessThreads(effectiveFocus);
      const res = resolveThreadReference(threads, ref, {
        focusedThreadId: effectiveFocus,
        project: proj ? proj.name : rawProj || null,
      });
      const now = Date.now();
      if (res.kind === "ambiguous") {
        const list = res.candidates.map((c) => `- ${formatThreadListLine(c, now)}`).join("\n");
        return { ok: false, kind: "ambiguous", text: `${res.reason}\n${list}` };
      }
      if (res.kind === "not_found") {
        const hints: string[] = [];
        if (res.focused) hints.push(`Open thread: ${formatThreadListLine(res.focused, now)}`);
        if (res.running.length > 0) {
          hints.push(`Running threads:\n${res.running.slice(0, 4).map((r) => `- ${formatThreadListLine(r, now)}`).join("\n")}`);
        }
        return {
          ok: false,
          kind: "not_found",
          text: hints.length > 0 ? `${res.reason}\n${hints.join("\n")}` : res.reason,
        };
      }
      const stored = this.store.findSession(res.thread.id);
      const folder = stored
        ? this.store.listFolders({ includeGeneral: true }).find((p) => p.id === stored.session.projectId) ?? null
        : null;
      if (!stored || !folder) {
        return { ok: false, kind: "not_found", text: `Thread ${res.thread.id.slice(0, 8)} no longer exists.` };
      }
      return {
        ok: true,
        session: stored.session,
        project: folder,
        projectName: folder.cwd ? projectLabel(folder) : "General",
        thread: res.thread,
        ...(res.alternates ? { alternates: res.alternates } : {}),
      };
    };

    const requireAuthForDestructive = (title: string, detail: string, turn: number, isPreAuthorized: boolean, onAllow: () => Promise<string>) => {
      if (isPreAuthorized) {
        return onAllow()
          .then((text) => ({ ok: true, text }))
          .catch((err) => ({ ok: false, text: errorInfo(err).message }));
      }
      const auth = this.authorizationsFor().request({
        kind: "launch",
        title,
        detail,
        allowLabel: "Allow",
        denyLabel: "Cancel",
        createdTurn: turn,
        onDecide: async (allow) => {
          if (!allow) return { ok: true, message: "Cancelled." };
          try {
            const message = await onAllow();
            return { ok: true, message };
          } catch (err) {
            return { ok: false, message: errorInfo(err).message };
          }
        },
      });
      return Promise.resolve({
        ok: true,
        text: `Authorization required: "${auth.title}" is queued for user confirmation. Ask the user to click ${auth.allowLabel} or say "go ahead".`,
      });
    };

    return {
      browser: this.browserAutomationBridge(),
      resolveProjectPath: async (name) => {
        const proj = findProject(name);
        if (!proj) return null;
        return { name: proj.name, cwd: await this.localRootFor(proj.cwd) };
      },
      currentProjectPath: async () => {
        const allProjects = this.store.listFolders({ includeGeneral: true });
        const sessions = allProjects
          .flatMap((p) =>
            this.store
              .listSessionsByProject(p.id)
              .filter((s) => s.origin !== "research-worker" && s.origin !== "orchestrator-worker")
              .map((s) => ({ session: s, project: p, projectName: p.cwd ? projectLabel(p) : "General" })),
          )
          .sort((a, b) => (Date.parse(b.session.activityAt) || 0) - (Date.parse(a.session.activityAt) || 0));
        for (const entry of sessions) {
          if (!entry.project.cwd) continue;
          try {
            const localRoot = await this.localRootFor(entry.project.cwd);
            if ((await stat(localRoot)).isDirectory()) {
              return { name: entry.projectName, cwd: localRoot };
            }
          } catch {
            /* skip deleted/temporary project folders */
          }
        }
        return null;
      },
      execute: async (rawAction, params, context) => {
        const action = rawAction.trim().toLowerCase().replace(/[\s-]+/g, "_");
        const effectiveFocusedId =
          context.focusedSessionId !== undefined ? context.focusedSessionId : this.focusedUiContext.sessionId;
        const resolveSession = (rawRef?: unknown, projectQuery?: unknown) =>
          resolveSessionWithFocus(rawRef, projectQuery, effectiveFocusedId);
        const pStr = (key: string, max = 4000): string =>
          typeof params[key] === "string" ? (params[key] as string).trim().slice(0, max) : "";
        const pBool = (key: string): boolean | undefined => (typeof params[key] === "boolean" ? (params[key] as boolean) : undefined);
        const pNum = (key: string): number | undefined =>
          typeof params[key] === "number" && Number.isFinite(params[key] as number) ? (params[key] as number) : undefined;

        try {
          switch (action) {
            case "overview": {
              const projects = listIndexedProjects();
              const recentRuns = this.store.listRecentOrchestratorRuns(5);
              const yolo = this.store.getYoloSettings().enabled;
              const liveThreads = [...this.live.entries()].filter(([, l]) => Boolean(l.activeTurnId)).length;
              const waiting = [...this.live.entries()].filter(([, l]) => l.pendingApprovals.size > 0 || l.pendingInputs.size > 0).length;
              const voiceBrain = this.voiceService?.settings.get().brain;
              const lines = [
                `Ancilla Overview: ${projects.length} projects, ${liveThreads} active thread(s), ${waiting} waiting approval(s), YOLO=${yolo ? "ON" : "OFF"}.`,
                ...(voiceBrain ? [`Assistant voice brain: ${voiceBrain.kind}${"model" in voiceBrain && voiceBrain.model ? ` (${voiceBrain.model})` : ""}`] : []),
                ...(recentRuns.length > 0
                  ? [
                      `Recent Orchestrator runs:`,
                      ...recentRuns.slice(0, 4).map((r) => {
                        const v = this.orchestratorJobs.view(r);
                        return `- ${r.id.slice(0, 8)} [${v.status} W${v.wave}/${v.maxWaves}] "${r.prompt.slice(0, 80)}"${v.failure ? ` — ${v.failure.slice(0, 100)}` : ""}`;
                      }),
                    ]
                  : ["No recent Orchestrator runs."]),
              ];
              return { ok: true, text: lines.join("\n") };
            }

            case "navigate": {
              const tab = pStr("tab", 60) || pStr("page", 60) || pStr("target", 60);
              const lowerTab = tab.toLowerCase();
              if (lowerTab === "settings") {
                this.emitAppControl({ kind: "open_settings" });
                return { ok: true, text: "Opened Settings in Ancilla." };
              }
              if (lowerTab === "usage") {
                this.emitAppControl({ kind: "open_usage" });
                return { ok: true, text: "Opened Usage panel in Ancilla." };
              }
              if (lowerTab === "browser") {
                this.emitAppControl({ kind: "open_browser" });
                return { ok: true, text: "Opened integrated Browser in Ancilla." };
              }
              if (lowerTab === "orchestrator" || lowerTab === "orchestrator_studio" || lowerTab === "studio") {
                this.emitAppControl({ kind: "open_orchestrator_studio" });
                return { ok: true, text: "Opened Orchestrator Studio in Ancilla." };
              }
              if (lowerTab === "sidebar") {
                this.emitAppControl({ kind: "toggle_sidebar", enabled: pBool("enabled") });
                return { ok: true, text: "Toggled sidebar in Ancilla." };
              }
              if (lowerTab === "inspector") {
                this.emitAppControl({ kind: "toggle_inspector", enabled: pBool("enabled") });
                return { ok: true, text: "Toggled inspector panel in Ancilla." };
              }
              if (tab) {
                this.emitAppControl({ kind: "open_assistant_tab", tab: lowerTab });
                return { ok: true, text: `Navigated to ${lowerTab} in Ancilla.` };
              }
              return { ok: false, text: "Specify tab/page to navigate to (settings, usage, browser, orchestrator_studio, home, memory, tasks, connectors, desktop, persona, voice, sidebar, inspector)." };
            }

            case "list_projects":
            case "find_project": {
              const projects = listIndexedProjects();
              const query = pStr("query", 200) || pStr("project", 200) || pStr("name", 200);
              const limit = Math.max(1, Math.min(100, Math.trunc(pNum("limit") ?? 25)));
              const ranked = searchProjectsFuzzy(projects, query, limit);
              if (ranked.length === 0) {
                if (query) {
                  // Fallback: search unregistered local folders in $HOME and common workspace roots (bounded, depth <= 2)
                  const home = homedir();
                  const scanRoots = [
                    home,
                    join(home, "Documents"),
                    join(home, "Projects"),
                    join(home, "projects"),
                    join(home, "workspace"),
                    join(home, "workspaces"),
                    join(home, "Desktop"),
                    join(home, "Downloads"),
                    join(home, "nexus"),
                  ];
                  const seenPaths = new Set<string>(projects.map((p) => p.cwd));
                  const diskCandidates: Array<{ name: string; cwd: string }> = [];
                  for (const root of scanRoots) {
                    if (diskCandidates.length >= 300) break;
                    try {
                      const entries = await readdir(root, { withFileTypes: true });
                      for (const ent of entries) {
                        if (diskCandidates.length >= 300) break;
                        if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "node_modules") continue;
                        const fullPath = join(root, ent.name);
                        if (seenPaths.has(fullPath)) continue;
                        seenPaths.add(fullPath);
                        diskCandidates.push({ name: ent.name, cwd: fullPath });
                      }
                    } catch {
                      /* root does not exist or unreadable */
                    }
                  }
                  const diskRanked = searchProjectsFuzzy(diskCandidates, query, Math.min(limit, 10));
                  if (diskRanked.length > 0) {
                    const diskLines = diskRanked.map(({ project }) => `- ${project.name} | ${project.cwd}`);
                    return {
                      ok: true,
                      text:
                        `No registered Ancilla project matched "${query}" across ${projects.length} registered projects, ` +
                        `but found ${diskRanked.length} matching folder${diskRanked.length === 1 ? "" : "s"} on disk:\n` +
                        `${diskLines.join("\n")}\n` +
                        `You can register and open one with ancilla_control action="add_project" path="<folder path>".`,
                    };
                  }
                }
                return {
                  ok: true,
                  text: query
                    ? `No project or local folder matched "${query}" across ${projects.length} registered projects.`
                    : "No projects are registered yet.",
                };
              }
              const lines = ranked.map(
                ({ project }) =>
                  `${project.name}${project.pinned ? " ★" : ""} | ${project.threads} thread${project.threads === 1 ? "" : "s"} | ${project.cwd}`,
              );
              const header = query
                ? `Found ${ranked.length} project match${ranked.length === 1 ? "" : "es"} for "${query}" (of ${projects.length} total):`
                : `Registered projects (showing ${ranked.length} of ${projects.length}):`;
              return { ok: true, text: `${header}\n${lines.join("\n")}` };
            }

            case "open_project": {
              const query = pStr("query", 200) || pStr("project", 200) || pStr("name", 200);
              const proj = findProject(query);
              if (!proj) return { ok: false, text: `No project matched "${query}".` };
              const latestSession = this.store
                .listSessionsByProject(proj.id)
                .filter((s) => s.origin !== "research-worker" && s.origin !== "orchestrator-worker")
                .sort((a, b) => (Date.parse(b.activityAt) || 0) - (Date.parse(a.activityAt) || 0))[0];
              this.emitAppControl({
                kind: "open_project",
                projectId: String(proj.id),
                projectCwd: proj.cwd,
                sessionId: latestSession?.id ?? null,
              });
              return {
                ok: true,
                text: `Opened project "${proj.name}" (${proj.cwd})${latestSession ? ` — latest thread: "${latestSession.title}" (${latestSession.id.slice(0, 8)})` : " (no threads yet)"}.`,
              };
            }

            case "add_project":
            case "create_project": {
              const rawPath = pStr("path", 800) || pStr("cwd", 800);
              if (!rawPath) return { ok: false, text: "Provide path/cwd of the folder to add as a project." };
              const norm = normalizeCwd(rawPath);
              const localCheck = await this.localRootFor(norm);
              const existsAsDir = await stat(localCheck).then((s) => s.isDirectory(), () => false);
              if (!existsAsDir) {
                return { ok: false, text: `Directory does not exist: ${localCheck}` };
              }
              const proj = this.store.upsertProject(norm);
              const customName = pStr("name", 120);
              if (customName) this.store.renameProject(proj.cwd, customName);
              this.notifySessionsChange();
              this.emitAppControl({ kind: "open_project", projectId: String(proj.id), projectCwd: proj.cwd });
              return { ok: true, text: `Added project "${customName || projectLabel(proj)}" at ${proj.cwd}.` };
            }

            case "rename_project": {
              const proj = findProject(pStr("project", 200) || pStr("query", 200));
              const newName = pStr("newName", 120) || pStr("name", 120);
              if (!proj) return { ok: false, text: "Specify which project to rename." };
              if (!newName) return { ok: false, text: "Provide newName." };
              this.store.renameProject(proj.cwd, newName);
              this.notifySessionsChange();
              return { ok: true, text: `Renamed project "${proj.name}" to "${newName}".` };
            }

            case "pin_project": {
              const proj = findProject(pStr("project", 200) || pStr("query", 200));
              if (!proj) return { ok: false, text: "Specify which project to pin/unpin." };
              const pinned = pBool("pinned") ?? !proj.pinned;
              this.store.setPinned(proj.cwd, pinned);
              this.notifySessionsChange();
              return { ok: true, text: `${pinned ? "Pinned" : "Unpinned"} project "${proj.name}".` };
            }

            case "remove_project": {
              const proj = findProject(pStr("project", 200) || pStr("query", 200));
              if (!proj) return { ok: false, text: "Specify which project to hide/remove." };
              return await requireAuthForDestructive(
                `Remove project "${proj.name}" from Ancilla sidebar`,
                proj.cwd,
                context.turn,
                context.isPreAuthorized,
                async () => {
                  this.store.setHidden(proj.cwd, true);
                  this.notifySessionsChange();
                  return `Hid project "${proj.name}" from Ancilla.`;
                },
              );
            }

            case "list_threads": {
              const rawProj = pStr("project", 200);
              const proj = rawProj ? findProject(rawProj) : null;
              const rawFilter = pStr("filter", 30).toLowerCase();
              const filter =
                rawFilter === "running" || rawFilter === "ongoing" || rawFilter === "working"
                  ? "running"
                  : rawFilter === "waiting"
                    ? "waiting"
                    : rawFilter === "active"
                      ? "active"
                      : "all";
              const limit = Math.max(1, Math.min(50, Math.trunc(pNum("limit") ?? 15)));
              const now = Date.now();
              const rows = this.buildHarnessThreads(effectiveFocusedId)
                .filter((t) => {
                  if (filter === "active") {
                    if (t.state !== "running" && t.state !== "waiting") return false;
                  } else if (filter !== "all" && t.state !== filter) {
                    return false;
                  }
                  if (proj) return t.project.toLowerCase() === proj.name.toLowerCase();
                  if (rawProj) return t.project.toLowerCase().includes(rawProj.toLowerCase());
                  return true;
                })
                .slice(0, limit);
              if (rows.length === 0) return { ok: true, text: "No matching threads found." };
              return {
                ok: true,
                text: rows.map((t) => formatThreadListLine(t, now)).join("\n"),
              };
            }

            case "read_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const count = Math.max(1, Math.min(20, Math.trunc(pNum("count") ?? 8)));
              const detail = await this.inspectHarnessThread(resolved.session.id, count, effectiveFocusedId);
              if (!detail) return { ok: false, text: "Thread could not be inspected." };
              return {
                ok: true,
                text: formatThreadDetail(detail, Date.now(), resolved.alternates),
              };
            }

            case "create_thread": {
              const proj = pStr("project", 200) ? findProject(pStr("project", 200)) : null;
              const cwd = proj ? proj.cwd : "";
              const providerId = pStr("providerId", 40) ? this.normalizeProviderId(pStr("providerId", 40)) : this.threadProvider(cwd).providerId;
              const accountId = pStr("accountId", 120) || (cwd ? this.threadProvider(cwd).accountId : null);
              const modelId = pStr("modelId", 160) || undefined;
              const yolo = this.store.getYoloSettings().enabled;
              const created = await this.startSession(cwd, yolo ? "allowAll" : undefined, modelId, accountId, providerId);
              const sessionId = String(created["sessionId"]);
              const title = pStr("title", 120);
              if (title) this.store.updateSession(sessionId, { title, titleSource: "user" });
              this.notifySessionsChange();
              this.setFocusedUiContext({ sessionId, project: cwd || null });
              this.emitAppControl({ kind: "open_thread", sessionId, projectCwd: cwd || null });
              return { ok: true, text: `Created and opened thread ${sessionId.slice(0, 8)} in ${proj?.name ?? "General"} (${providerId}${modelId ? `:${modelId}` : ""}).` };
            }

            case "open_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              this.setFocusedUiContext({ sessionId: found.session.id, project: found.project.cwd || null });
              this.emitAppControl({
                kind: "open_thread",
                sessionId: found.session.id,
                projectId: String(found.project.id),
                projectCwd: found.project.cwd || null,
              });
              return { ok: true, text: `Opened thread "${found.session.title}" (${found.session.id.slice(0, 8)}) in ${found.projectName}.` };
            }

            case "send_message": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              const message = pStr("message", 16_000) || pStr("text", 16_000) || pStr("prompt", 16_000);
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              if (!message) return { ok: false, text: "Provide message text." };
              const managed = await this.hostForSession(found.session.id);
              if (this.store.getYoloSettings().enabled) {
                await this.applyApprovalMode(managed.manager, found.session.id, "allowAll").catch(() => undefined);
              }
              this.wake(found.session.id);
              const live = this.liveFor(found.session.id);
              const rev = ++live.activityRevision;
              const ack = await managed.manager.sendTurn(found.session.id, message);
              this.afterTurnAccepted(found.session.id, managed, ack, live, rev);
              this.setFocusedUiContext({ sessionId: found.session.id, project: found.project.cwd || null });
              this.emitAppControl({ kind: "open_thread", sessionId: found.session.id, projectCwd: found.project.cwd || null });
              return { ok: true, text: `Sent message to thread "${found.session.title}" (${found.session.id.slice(0, 8)}). Turn started (${ack.turnId ?? "active"}).` };
            }

            case "interrupt_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              const mgr = await this.managerForSession(found.session.id);
              await mgr.interruptTurn(found.session.id);
              return { ok: true, text: `Interrupted active turn in thread "${found.session.title}" (${found.session.id.slice(0, 8)}).` };
            }

            case "compact_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              const mgr = await this.managerForSession(found.session.id);
              await mgr.compactSession(found.session.id);
              return { ok: true, text: `Compacted context for thread "${found.session.title}".` };
            }

            case "fork_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              const mgr = await this.managerForSession(found.session.id);
              const forked = await mgr.forkSession(found.session.id);
              const newId = String(forked.sessionId);
              this.notifySessionsChange();
              this.setFocusedUiContext({ sessionId: newId, project: found.project.cwd || null });
              this.emitAppControl({ kind: "open_thread", sessionId: newId, projectCwd: found.project.cwd || null });
              return { ok: true, text: `Forked thread "${found.session.title}" -> new thread ${newId.slice(0, 8)}.` };
            }

            case "archive_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              const archived = pBool("archived") ?? true;
              this.store.updateSession(found.session.id, { archived });
              this.notifySessionsChange();
              return { ok: true, text: `${archived ? "Archived" : "Unarchived"} thread "${found.session.title}".` };
            }

            case "rename_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              const title = pStr("title", 120) || pStr("newTitle", 120);
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              if (!title) return { ok: false, text: "Provide title." };
              this.store.updateSession(found.session.id, { title, titleSource: "user" });
              this.notifySessionsChange();
              return { ok: true, text: `Renamed thread to "${title}".` };
            }

            case "delete_thread": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              return await requireAuthForDestructive(
                `Delete thread "${found.session.title}"`,
                `${found.projectName} · ${found.session.id}`,
                context.turn,
                context.isPreAuthorized,
                async () => {
                  this.orchestratorJobs?.clearSessionPolicy(found.session.id);
                  this.store.deleteSession(found.session.id);
                  this.notifySessionsChange();
                  return `Deleted thread "${found.session.title}".`;
                },
              );
            }

            case "switch_model": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              const modelId = pStr("modelId", 160) || pStr("model", 160);
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              if (!modelId) return { ok: false, text: "Provide modelId." };
              await this.setThreadModel(found.session.id, { modelId });
              return { ok: true, text: `Switched thread "${found.session.title}" to model "${modelId}".` };
            }

            case "set_reasoning_effort":
            case "set_effort": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              const rawEffort = params["reasoningEffort"] ?? params["effort"];
              const chosenEffort =
                rawEffort === null || rawEffort === "" || rawEffort === "default"
                  ? null
                  : typeof rawEffort === "string"
                    ? rawEffort.trim().toLowerCase()
                    : rawEffort;
              if (!isReasoningEffortOrNull(chosenEffort)) {
                return { ok: false, text: "reasoningEffort must be null/default or one of: none, minimal, low, medium, high, xhigh, max, ultra." };
              }
              const mgr = await this.managerForSession(found.session.id);
              await mgr.setReasoningEffort(found.session.id, chosenEffort);
              this.effortApplied.set(found.session.id, chosenEffort);
              return {
                ok: true,
                text: `Set reasoning effort for "${found.session.title}" (${found.session.id.slice(0, 8)}) to ${chosenEffort ?? "model default"}.`,
              };
            }

            case "set_thread_provider":
            case "switch_provider": {
              const rawProv = pStr("providerId", 40) || pStr("provider", 40);
              if (!isProviderId(rawProv)) {
                return { ok: false, text: "Provide a valid providerId (muse, codex, claude, gemini, api, etc.)." };
              }
              const rawAcct = params["accountId"];
              const accountId = typeof rawAcct === "string" && rawAcct.trim().length > 0 ? rawAcct.trim() : null;
              await this.validateProviderAccount(rawProv, accountId);
              const projQuery = pStr("project", 200);
              const proj = projQuery ? findProject(projQuery) : null;
              if (projQuery && !proj) return { ok: false, text: `No project matched "${projQuery}".` };
              const targetCwd = proj ? proj.cwd : "";
              this.store.transaction(() => {
                this.store.upsertProject(targetCwd);
                this.store.setDefaultProvider(targetCwd, rawProv, accountId);
              });
              this.notifySessionsChange();
              return {
                ok: true,
                text: `Set default thread provider${proj ? ` for "${proj.name}"` : " (global)"} to ${rawProv}${accountId ? ` (${accountId})` : ""}.`,
              };
            }

            case "set_approval_mode": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              const mode = pStr("mode", 40);
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              if (!isApprovalMode(mode)) return { ok: false, text: "mode must be onRequest, allowAll, denyUnmatched, or promptUnmatched." };
              const apply = async (): Promise<string> => {
                const mgr = await this.managerForSession(found.session.id);
                await this.applyApprovalMode(mgr, found.session.id, mode);
                return `Set approval mode of "${found.session.title}" to ${mode}.`;
              };
              if (mode === "allowAll" && !context.isPreAuthorized) {
                return await requireAuthForDestructive(
                  `Set approval mode of "${found.session.title}" to allowAll`,
                  `Permits autonomous edits and commands in thread ${found.session.id.slice(0, 8)}`,
                  context.turn,
                  false,
                  apply,
                );
              }
              return { ok: true, text: await apply() };
            }

            case "decide_approval": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok) return { ok: false, text: resolved.text };
              const found = resolved;
              const live = this.live.get(found.session.id);
              const approvalId = pStr("approvalId", 120) || (live ? [...live.pendingApprovals][0] ?? "" : "");
              if (!approvalId) return { ok: false, text: "No pending approval found in that thread." };
              const allow = pBool("allow") !== false;
              const feedback = pStr("feedback", 300) || null;
              const runDecide = async (): Promise<string> => {
                const mgr = await this.managerForSession(found.session.id);
                await mgr.decideApproval({
                  sessionId: found.session.id,
                  approvalId,
                  requirementId: null,
                  choiceId: allow ? "allow_once" : "deny_once",
                  feedback,
                });
                return `${allow ? "Approved" : "Denied"} pending request ${approvalId.slice(0, 8)} in "${found.session.title}".`;
              };
              if (allow && !context.isPreAuthorized) {
                return await requireAuthForDestructive(
                  `Approve pending request in "${found.session.title}"`,
                  `Approval ${approvalId.slice(0, 8)}`,
                  context.turn,
                  false,
                  runDecide,
                );
              }
              return { ok: true, text: await runDecide() };
            }

            case "orchestrator_blueprint": {
              const catalog = await this.getOrchestratorCatalog(false);
              const presetId = pStr("presetId", 100);
              const preset =
                (presetId ? catalog.presets.find((p) => p.id === presetId || p.name.toLowerCase().includes(presetId.toLowerCase())) : null) ??
                catalog.presets.find((p) => p.strategy === "emergent-convergence") ??
                catalog.presets[0] ??
                null;
              const orchSel = params["orchestrator"] ? this.parseOrchestratorSelection(params["orchestrator"], "orchestrator") : preset?.orchestrator;
              const rawExecs = Array.isArray(params["executors"]) ? params["executors"] : null;
              const execSels = rawExecs && rawExecs.length > 0
                ? rawExecs.slice(0, DEFAULT_ORCHESTRATOR_LIMITS.maxExecutors).map((item, idx) => this.parseOrchestratorSelection(item, `executors[${idx}]`))
                : preset?.executors ?? [];
              if (!orchSel || execSels.length === 0) {
                return { ok: false, text: "Provide orchestrator + executors or select a presetId to preview a blueprint." };
              }
              const strategy = (pStr("strategy", 40) || preset?.strategy || "emergent-convergence") as OrchestratorConfig["strategy"];
              const workspaceAccess = (pStr("workspaceAccess", 30) || "workspace-write") as OrchestratorConfig["workspaceAccess"];
              const bp = compileTeamBlueprint({
                orchestrator: orchSel,
                executors: execSels,
                catalog: catalog.models,
                hardware: catalog.hardware,
                strategy,
                workspaceAccess,
              });
              return {
                ok: true,
                text: [
                  `Blueprint: ${bp.topologyName} (${strategy})`,
                  `Lead: ${bp.orchestrator.displayLabel} | Executors: ${bp.executors.map((e) => `${e.callsign}(${e.modelId}, ${e.executionMode})`).join(", ")}`,
                  `Synergies (${bp.synergies.length}): ${bp.synergies.map((s) => s.title).join(", ")}`,
                  ...(bp.warnings.length > 0 ? [`Warnings: ${bp.warnings.join(" | ")}`] : []),
                ].join("\n"),
              };
            }

            case "get_providers": {
              const accounts = this.store.listProviderAccounts();
              const lines = accounts.map(
                (a) => `${a.providerId}:${a.id} | ${a.name}${a.apiKind ? ` (${a.apiKind})` : ""}${a.apiBaseUrl ? ` | ${a.apiBaseUrl}` : ""}`,
              );
              return { ok: true, text: lines.length > 0 ? `Configured provider accounts (${lines.length}):\n${lines.join("\n")}` : "No provider accounts configured." };
            }

            case "refresh_providers":
            case "sync_mesh":
            case "discover_providers": {
              this.meshCache.invalidate();
              this.fleetCache = null;
              this.orchestratorCatalogCache = null;
              if (!this.options.cloudMode && this.options.dataDir !== ":memory:") {
                await this.syncTailnetMeshProviders().catch(() => undefined);
              }
              const view = await this.listProvidersView(true);
              const rawProviders = Array.isArray(view["providers"]) ? (view["providers"] as Array<Record<string, unknown>>) : [];
              const summaryLines = rawProviders.map((p) => {
                const binary = asRecord(p["binary"]);
                const rawAccts = Array.isArray(p["accounts"]) ? (p["accounts"] as Array<Record<string, unknown>>) : [];
                const accts = rawAccts
                  .map((a) => {
                    const id = typeof a["id"] === "string" ? a["id"] : "";
                    const name = typeof a["name"] === "string" ? a["name"] : id;
                    return `${name}${id.startsWith("api-mesh-") ? " [mesh]" : ""}`;
                  })
                  .join(", ");
                return `${String(p["id"] ?? "")} (${String(p["displayName"] ?? "")}): binary=${binary?.["available"] ? "yes" : "no"}, accounts=${rawAccts.length}${accts ? ` [${accts}]` : ""}`;
              });
              return {
                ok: true,
                text: `Refreshed providers & Tailscale mesh (${rawProviders.length} providers):\n${summaryLines.join("\n")}`,
              };
            }

            case "restart_hosts": {
              if (this.anythingRunning()) {
                return { ok: false, text: "Cannot restart hosts while a turn, approval, research run, compaction, or fork is active." };
              }
              return await requireAuthForDestructive(
                "Restart Ancilla provider hosts",
                "Restarts idle provider hosts to reload fresh model lists and runtime settings.",
                context.turn,
                context.isPreAuthorized,
                async () => {
                  const restartOp = this.restartChain.then(() =>
                    this.restartHosts("Hosts restarted via assistant control."),
                  );
                  this.restartChain = restartOp.catch(() => undefined);
                  await restartOp;
                  return "Restarted Ancilla provider hosts cleanly.";
                },
              );
            }

            case "orchestrator_models": {
              const cat = await this.getOrchestratorCatalog(pBool("refresh") === true);
              const lines = cat.models
                .filter((m) => m.available && !m.isCanonicalDuplicate)
                .slice(0, 40)
                .map((m) => `${m.providerId}:${m.modelId}${m.accountId ? ` (${m.accountId})` : ""} | ${m.displayLabel} | ${m.locality} | ${m.profile.family}/${m.profile.tier}${m.profile.hasVision ? " vision" : ""}`);
              return {
                ok: true,
                text: `Available Orchestrator models (${lines.length}) · GPUs: ${cat.hardware.gpuCount} (${(cat.hardware.totalGpuVramMiB / 1024).toFixed(1)} GiB):\n${lines.join("\n")}`,
              };
            }

            case "orchestrator_presets": {
              const cat = await this.getOrchestratorCatalog(false);
              if (cat.presets.length === 0) return { ok: true, text: "No Orchestrator presets available yet." };
              return {
                ok: true,
                text: cat.presets
                  .map((p) => `${p.id} | ${p.name} [${p.strategy}, verify=${p.verificationPolicy}] | Lead=${p.orchestrator.modelId} | Executors=${p.executors.map((e) => e.modelId).join(", ")}`)
                  .join("\n"),
              };
            }

            case "orchestrator_runs": {
              const proj = pStr("project", 200) ? findProject(pStr("project", 200)) : null;
              const allRuns = this.store.listRecentOrchestratorRuns(25);
              const filtered = proj
                ? allRuns.filter((r) => {
                    const s = this.store.findSession(r.sessionId);
                    return s?.cwd === proj.cwd;
                  })
                : allRuns;
              if (filtered.length === 0) {
                return { ok: true, text: proj ? `No Orchestrator runs found in project "${proj.name}".` : "No Orchestrator runs found." };
              }
              const lines = filtered.slice(0, 12).map((r) => {
                const v = this.orchestratorJobs.view(r);
                const s = this.store.findSession(r.sessionId);
                const pName = s?.cwd ? (this.store.listFolders().find((p) => p.cwd === s.cwd)?.displayName || s.cwd.split(/[\\/]/).pop()) : "General";
                const conv = v.convergence ? ` conv=${v.convergence.score}%` : "";
                return `${r.id.slice(0, 8)} | ${pName} | ${v.status} W${v.wave}/${v.maxWaves}${conv} | ${v.blackboard.length} artifacts | "${r.prompt.slice(0, 80)}"${v.failure ? ` | err: ${v.failure.slice(0, 120)}` : ""}`;
              });
              return { ok: true, text: `Orchestrator runs (${filtered.length}):\n${lines.join("\n")}` };
            }

            case "orchestrator_inspect": {
              const runRef = pStr("runId", 120) || pStr("id", 120);
              const allRuns = this.store.listRecentOrchestratorRuns(25);
              const rec = runRef
                ? allRuns.find((r) => r.id === runRef || r.id.startsWith(runRef)) ?? this.store.getOrchestratorRun(runRef)
                : allRuns[0] ?? null;
              if (!rec) return { ok: false, text: "No matching Orchestrator run found." };
              const v = this.orchestratorJobs.view(rec);
              const waveLines = v.waves.map(
                (w) =>
                  `- Wave ${w.wave} (${w.kind}): ${w.goal} -> ${w.dispatches.map((d) => `${d.callsign}:${d.status}(${d.toolCalls} tools${d.error ? `, err=${d.error.slice(0, 70)}` : ""})`).join(", ")}`,
              );
              const convLine = v.convergence
                ? `Convergence: ${v.convergence.score}/100 (${v.convergence.status}) · verify=${Math.round(v.convergence.verificationCoverage * 100)}% · agree=${Math.round(v.convergence.agreementScore * 100)}% · contradictions=${v.convergence.unresolvedContradictions}`
                : "";
              return {
                ok: true,
                text: [
                  `Run ${v.runId.slice(0, 8)} [${v.status} · phase=${v.phase} · W${v.wave}/${v.maxWaves}]`,
                  `Prompt: ${v.prompt}`,
                  `Lead: ${v.blueprint.orchestrator.displayLabel} | Executors: ${v.blueprint.executors.map((e) => `${e.callsign}(${e.modelId})`).join(", ")}`,
                  ...(convLine ? [convLine] : []),
                  ...(v.failure ? [`Failure: ${v.failure}`] : []),
                  `Blackboard artifacts: ${v.blackboard.length}`,
                  ...waveLines,
                  ...(v.synthesis ? [`\nSynthesis excerpt:\n${v.synthesis.slice(0, 1500)}`] : []),
                ].join("\n"),
              };
            }

            case "orchestrator_start": {
              const prompt = pStr("prompt", 16_000);
              if (!prompt) return { ok: false, text: "Provide prompt for orchestrator_start." };
              let targetRes = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!targetRes.ok && targetRes.kind === "ambiguous") {
                return { ok: false, text: targetRes.text };
              }
              if (!targetRes.ok) {
                const proj = pStr("project", 200) ? findProject(pStr("project", 200)) : null;
                const cwd = proj ? proj.cwd : "";
                const def = this.threadProvider(cwd);
                const created = await this.startSession(cwd, this.store.getYoloSettings().enabled ? "allowAll" : undefined, undefined, def.accountId, def.providerId);
                targetRes = resolveSession(String(created["sessionId"]));
              }
              if (!targetRes.ok) return { ok: false, text: "Could not resolve or create target thread for Orchestrator." };
              const target = targetRes;
              const thread = await this.buildOrchestratorThreadContext(target.session.id);
              if (!thread) return { ok: false, text: "Could not build thread context." };

              const catalog = await this.getOrchestratorCatalog(false);
              const presetId = pStr("presetId", 100);
              const preset =
                (presetId ? catalog.presets.find((p) => p.id === presetId || p.name.toLowerCase().includes(presetId.toLowerCase())) : null) ??
                catalog.presets.find((p) => p.strategy === "emergent-convergence") ??
                catalog.presets[0] ??
                null;
              if (!preset && !params["orchestrator"]) {
                return { ok: false, text: "No available Orchestrator preset or explicit orchestrator/executors config found." };
              }
              const orchSel = params["orchestrator"] ? this.parseOrchestratorSelection(params["orchestrator"], "orchestrator") : preset!.orchestrator;
              const rawExecs = Array.isArray(params["executors"]) ? params["executors"] : null;
              const execSels = rawExecs && rawExecs.length > 0
                ? rawExecs.slice(0, DEFAULT_ORCHESTRATOR_LIMITS.maxExecutors).map((item, idx) => this.parseOrchestratorSelection(item, `executors[${idx}]`))
                : preset!.executors;

              const config = normalizeOrchestratorConfig(
                {
                  orchestrator: orchSel,
                  executors: execSels,
                  strategy: (pStr("strategy", 40) || preset?.strategy || "emergent-convergence") as OrchestratorConfig["strategy"],
                  verificationPolicy: (pStr("verificationPolicy", 20) || preset?.verificationPolicy || "strict") as OrchestratorConfig["verificationPolicy"],
                  workspaceAccess: (pStr("workspaceAccess", 30) || "workspace-write") as OrchestratorConfig["workspaceAccess"],
                  maxWaves: pNum("maxWaves"),
                  maxParallel: pNum("maxParallel"),
                },
                thread.hasWorkspace,
              );
              const blueprint = compileTeamBlueprint({
                orchestrator: config.orchestrator,
                executors: config.executors,
                catalog: catalog.models,
                hardware: catalog.hardware,
                strategy: config.strategy,
                workspaceAccess: config.workspaceAccess,
              });
              const runId = uuidv7();
              const createdAt = nowIso();
              const initialView: OrchestratorRunView = {
                runId,
                sessionId: target.session.id,
                status: "queued",
                phase: "initializing",
                prompt,
                wave: 0,
                maxWaves: config.maxWaves,
                blueprint,
                config,
                waves: [],
                blackboard: [],
                synergiesTriggered: [],
                convergence: null,
                missionChecklist: [],
                hypotheses: [],
                synthesis: null,
                synthesisPath: null,
                failure: null,
                usage: { ...ZERO_USAGE },
                createdAt,
                startedAt: null,
                endedAt: null,
              };
              const record = this.store.createOrchestratorRun({
                id: runId,
                sessionId: target.session.id,
                commandId: uuidv7(),
                prompt,
                config,
                blueprint,
                state: initialView,
                createdAt,
              });
              this.store.updateSession(target.session.id, { activityAt: createdAt });
              this.orchestratorJobs.start(record, thread);
              this.emitAppControl({ kind: "open_thread", sessionId: target.session.id, projectCwd: target.project.cwd || null });
              return {
                ok: true,
                text: `Started Orchestrator run ${runId.slice(0, 8)} in "${target.projectName}" (${config.strategy}, maxWaves=${config.maxWaves}, Lead=${blueprint.orchestrator.displayLabel}, Executors=${blueprint.executors.map((e) => e.callsign).join(", ")}).`,
              };
            }

            case "orchestrator_stop": {
              const runRef = pStr("runId", 120) || pStr("id", 120);
              const running = this.store.listRunningOrchestratorRuns();
              const rec = runRef ? running.find((r) => r.id === runRef || r.id.startsWith(runRef)) ?? this.store.getOrchestratorRun(runRef) : running[0] ?? null;
              if (!rec) return { ok: false, text: "No active Orchestrator run found to stop." };
              this.orchestratorJobs.stop(rec.id, pBool("writeSynthesis") !== false);
              return { ok: true, text: `Stopped Orchestrator run ${rec.id.slice(0, 8)}.` };
            }

            case "orchestrator_inject_change": {
              const runRef = pStr("runId", 120) || pStr("id", 120);
              const running = this.store.listRunningOrchestratorRuns();
              const rec = runRef ? running.find((r) => r.id === runRef || r.id.startsWith(runRef)) ?? this.store.getOrchestratorRun(runRef) : running[0] ?? null;
              if (!rec) return { ok: false, text: "No active Orchestrator run found for change injection." };
              const rawKind = pStr("kind", 32).toLowerCase();
              const kind: OrchestratorPremiseKind =
                rawKind === "assumption" || rawKind === "requirement" || rawKind === "permission" ? rawKind : "evidence";
              const rawAction = pStr("action", 32).toLowerCase();
              const action: OrchestratorChangeEvent["action"] =
                rawAction === "invalidate" || rawAction === "revoke" || rawAction === "add" ? rawAction : "update";
              const premiseId = pStr("premiseId", 120) || (kind === "permission" ? "perm:workspace" : `${kind}:live`);
              const summary = pStr("summary", 400) || `Mid-run ${kind} ${action} on ${premiseId}`;
              const rawAccess = pStr("newWorkspaceAccess", 32);
              const newWorkspaceAccess: OrchestratorWorkspaceAccess | undefined =
                rawAccess === "read-only" || rawAccess === "workspace-write" || rawAccess === "full" ? rawAccess : undefined;
              const newDigest = pStr("newDigest", 200) || undefined;
              const correlationGroup = pStr("correlationGroup", 120) || undefined;
              const rawScope = pStr("correlationScope", 32);
              const correlationScope: OrchestratorChangeEvent["correlationScope"] | undefined =
                rawScope === "group" || rawScope === "premise-only" ? rawScope : undefined;
              const rawFiles = params["affectedFiles"];
              const affectedFiles = Array.isArray(rawFiles)
                ? rawFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0).map((f) => f.trim())
                : undefined;
              const injected = this.orchestratorJobs.injectChange(rec.id, {
                kind,
                premiseId,
                action,
                summary,
                ...(newDigest ? { newDigest } : {}),
                ...(correlationGroup ? { correlationGroup } : {}),
                ...(correlationScope ? { correlationScope } : {}),
                ...(newWorkspaceAccess ? { newWorkspaceAccess } : {}),
                ...(affectedFiles && affectedFiles.length > 0 ? { affectedFiles } : {}),
              });
              if (!injected) return { ok: false, text: `Orchestrator run ${rec.id.slice(0, 8)} is not actively executing.` };
              return {
                ok: true,
                text: `Injected ${kind} ${action} (${premiseId}) into run ${rec.id.slice(0, 8)} at epoch E${injected.view.resilience?.stateEpoch ?? 1}.`,
              };
            }

            case "orchestrator_open_studio": {
              this.emitAppControl({ kind: "open_orchestrator_studio" });
              return { ok: true, text: "Opened Orchestrator Studio." };
            }

            case "orchestrator_set_mode": {
              const enabled = pBool("enabled") ?? true;
              this.emitAppControl({ kind: "set_orchestrator_mode", enabled });
              return { ok: true, text: `${enabled ? "Enabled" : "Disabled"} Orchestrator Mode in the composer.` };
            }

            case "gpu_status":
            case "local_models": {
              if (!this.localRuntime) return { ok: false, text: "Local runtime manager is not active on this server." };
              const st = await this.localRuntime.status({ refresh: true });
              const gpus = (st.hardware?.gpus ?? [])
                .map((g) => `GPU ${g.index}: ${g.name} (${g.memoryUsedMiB}/${g.memoryTotalMiB} MiB)`)
                .join("; ");
              const loaded = (st.instances ?? []).map(
                (r) => `${r.modelId} [port ${r.port}, gpus=${r.gpuIds.join(",")}, ctx=${r.contextLength}]`,
              );
              const avail = (st.models ?? []).map((m) => m.id);
              return {
                ok: true,
                text: [
                  `GPUs: ${gpus || "none detected"}`,
                  `Loaded resident models (${loaded.length}): ${loaded.join(", ") || "none"}`,
                  `Discovered local models (${avail.length}): ${avail.join(", ") || "none"}`,
                ].join("\n"),
              };
            }

            case "load_local_model": {
              if (!this.localRuntime) return { ok: false, text: "Local runtime manager is not active." };
              const modelId = pStr("modelId", 160) || pStr("model", 160);
              if (!modelId) return { ok: false, text: "Provide modelId to load." };
              const res = await this.localRuntime.ensureModelReady(modelId);
              const release = res.acquireRequestLease();
              release();
              return {
                ok: true,
                text: `Loaded local model "${res.resolvedModelId}" on ${res.upstreamBaseUrl} (ctx=${res.instance.contextLength}).`,
              };
            }

            case "unload_local_model": {
              if (!this.localRuntime) return { ok: false, text: "Local runtime manager is not active." };
              const modelId = pStr("modelId", 160) || pStr("model", 160);
              if (!modelId) return { ok: false, text: "Provide modelId to unload." };
              const res = await this.localRuntime.unloadModel(modelId, { force: pBool("force") === true });
              return { ok: true, text: `Unloaded: ${res.unloaded.join(", ") || "none (not currently loaded)"}.` };
            }

            case "unload_all_local_models": {
              if (!this.localRuntime) return { ok: false, text: "Local runtime manager is not active." };
              const res = await this.localRuntime.unloadAll({ force: pBool("force") === true });
              return { ok: true, text: `Unloaded all local models: ${res.unloaded.join(", ") || "none"}${res.skippedBusy.length > 0 ? ` (busy skipped: ${res.skippedBusy.join(", ")})` : ""}.` };
            }

            case "local_runtime_status": {
              if (!this.localRuntime) return { ok: false, text: "Built-in local runtime manager is not active on this server." };
              const st = await this.localRuntime.status({ refresh: pBool("refresh") !== false });
              const gpus = (st.hardware?.gpus ?? [])
                .map((g) => `GPU ${g.index}: ${g.name} (${g.memoryUsedMiB}/${g.memoryTotalMiB} MiB)`)
                .join("; ");
              const loaded = (st.instances ?? []).map(
                (r) => `${r.modelId} [${r.status}, port ${r.port}, gpus=${r.gpuIds.join(",")}, ctx=${r.contextLength}, slots=${r.parallelSlots}, active=${r.activeRequests}]`,
              );
              return {
                ok: true,
                text: [
                  `Local Runtime: enabled=${st.enabled} | channel=${st.config.channel} | llama-server=${st.llamaBinary.available ? `${st.llamaBinary.version ?? "installed"} (${st.llamaBinary.accelerator}, ${st.llamaBinary.source})` : "not installed"}`,
                  `GPUs: ${gpus || "none detected"}`,
                  `Resident instances (${loaded.length}): ${loaded.join("; ") || "none"}`,
                  `Discovered models: ${st.models.length} | Default slots=${st.config.defaultParallelSlots}, KV=${st.config.defaultKvCacheType}`,
                ].join("\n"),
              };
            }

            case "local_runtime_scan": {
              if (!this.localRuntime) return { ok: false, text: "Built-in local runtime manager is not active." };
              const st = await this.localRuntime.scan();
              this.meshCache.invalidate();
              this.fleetCache = null;
              this.orchestratorCatalogCache = null;
              if (!this.options.cloudMode && this.options.dataDir !== ":memory:") {
                await this.syncTailnetMeshProviders().catch(() => undefined);
              }
              return {
                ok: true,
                text: `Scanned local models: discovered ${st.models.length} model(s): ${st.models.slice(0, 20).map((m) => m.id).join(", ") || "none"}.`,
              };
            }

            case "local_runtime_check_updates": {
              if (!this.localRuntime) return { ok: false, text: "Built-in local runtime manager is not active." };
              const u = await this.localRuntime.checkUpdates();
              if (!u.ok) return { ok: false, text: u.error ?? "Failed to check local runtime updates." };
              return {
                ok: true,
                text: [
                  `Local runtime channel: ${u.channel} (${u.platform}/${u.arch}, accelerator=${u.accelerator})`,
                  `Installed: ${u.currentVersion ?? "unknown"}${u.currentBuild ? ` (b${u.currentBuild})` : ""} | Pinned: ${u.pinnedTag} | Latest: ${u.latestTag ?? "unknown"}`,
                  `Update available: ${u.updateAvailable ? "yes" : "no"}${u.recommendedAssetName ? ` | Asset: ${u.recommendedAssetName}` : ""}`,
                ].join("\n"),
              };
            }

            case "local_runtime_install_update": {
              if (!this.localRuntime) return { ok: false, text: "Built-in local runtime manager is not active." };
              const rawChannel = pStr("channel", 20).toLowerCase();
              const channel = rawChannel === "stable" || rawChannel === "latest" ? rawChannel : undefined;
              return await requireAuthForDestructive(
                `Install llama.cpp runtime update${channel ? ` (${channel} channel)` : ""}`,
                `Downloads and installs the managed llama.cpp runtime binary for ${channel ?? "configured"} channel.`,
                context.turn,
                context.isPreAuthorized,
                async () => {
                  const res = await this.localRuntime!.installUpdate(channel ? { channel } : undefined);
                  this.meshCache.invalidate();
                  this.fleetCache = null;
                  this.orchestratorCatalogCache = null;
                  if (!this.options.cloudMode && this.options.dataDir !== ":memory:") {
                    await this.syncTailnetMeshProviders().catch(() => undefined);
                  }
                  return `Installed llama.cpp ${res.install.tag} (${res.install.channel} channel) at ${res.install.binaryPath}.`;
                },
              );
            }

            case "local_runtime_slots": {
              if (!this.localRuntime) return { ok: false, text: "Built-in local runtime manager is not active." };
              const model = pStr("model", 160) || pStr("modelId", 160) || null;
              const res = await this.localRuntime.fetchSlots(model);
              return {
                ok: res.status >= 200 && res.status < 300,
                text: typeof res.body === "string" ? res.body : JSON.stringify(res.body, null, 2).slice(0, 8000),
              };
            }

            case "get_settings": {
              const yolo = this.store.getYoloSettings();
              const sandbox = this.store.getSandboxSettings();
              const research = this.store.getResearchSettings();
              const threadProvider = this.threadProvider("");
              const voice = this.voiceService?.settings.get() ?? null;
              return {
                ok: true,
                text: JSON.stringify(
                  { yolo, sandbox, research, threadProvider, voiceBrain: voice?.brain ?? null, voiceProactive: voice?.proactive ?? null },
                  null,
                  2,
                ),
              };
            }

            case "set_sandbox_mode":
            case "set_sandbox": {
              const disabledArg = pBool("disabled");
              const enabledArg = pBool("enabled");
              const disabled = disabledArg !== undefined ? disabledArg : enabledArg !== undefined ? !enabledArg : undefined;
              if (disabled === undefined) {
                return { ok: false, text: "Provide boolean disabled (or enabled) for set_sandbox_mode." };
              }
              const applySandbox = async (): Promise<string> => {
                const prev = this.store.getSandboxSettings().disabled;
                const updated = this.store.setSandboxSettings({ disabled });
                if (prev !== updated.disabled) {
                  const restartOp = this.restartChain.then(() => this.restartHosts());
                  this.restartChain = restartOp.catch(() => undefined);
                }
                this.emit("ancilla", { type: "settings-changed" });
                return `Sandbox mode is now ${updated.disabled ? "DISABLED (unsandboxed)" : "ENABLED (sandboxed)"}.`;
              };
              if (disabled && !context.isPreAuthorized) {
                return await requireAuthForDestructive(
                  "Disable Ancilla execution sandbox",
                  "Allows provider commands to run without OS sandbox isolation.",
                  context.turn,
                  false,
                  applySandbox,
                );
              }
              return { ok: true, text: await applySandbox() };
            }

            case "set_research_settings": {
              const enabled = pBool("enabled");
              const patch: { enabled?: boolean; config?: Partial<ResearchConfig> } = {};
              if (enabled !== undefined) patch.enabled = enabled;
              if (typeof params["config"] === "object" && params["config"] !== null) {
                patch.config = params["config"] as Partial<ResearchConfig>;
              }
              if (patch.enabled === undefined && !patch.config) {
                return { ok: false, text: "Provide enabled and/or config for set_research_settings." };
              }
              const updated = this.store.setResearchSettings(patch);
              this.emit("ancilla", { type: "settings-changed" });
              return { ok: true, text: `Updated Deep Research settings (enabled=${updated.enabled}).` };
            }

            case "set_yolo": {
              const enabled = pBool("enabled");
              if (enabled === undefined) return { ok: false, text: "Provide boolean enabled for set_yolo." };
              if (enabled && !context.isPreAuthorized) {
                return await requireAuthForDestructive(
                  "Enable YOLO Auto-Approval Mode across Ancilla",
                  "Allows autonomous tool execution without per-action prompts.",
                  context.turn,
                  false,
                  async () => {
                    this.store.setYoloSettings({ enabled: true });
                    this.emit("ancilla", { type: "settings-changed" });
                    return "Enabled YOLO mode.";
                  },
                );
              }
              this.store.setYoloSettings({ enabled });
              this.emit("ancilla", { type: "settings-changed" });
              return { ok: true, text: `${enabled ? "Enabled" : "Disabled"} YOLO auto-approval mode.` };
            }

            case "get_voice_settings": {
              const vs = this.voiceFor().settings.get();
              return { ok: true, text: JSON.stringify(vs, null, 2) };
            }

            case "set_voice_settings":
            case "set_voice_model": {
              const vs = this.voiceFor();
              const patch: Record<string, unknown> = { ...params };
              if (action === "set_voice_model") {
                const model = pStr("model", 160) || pStr("modelId", 160);
                const providerId = pStr("providerId", 40);
                const accountId = pStr("accountId", 120) || null;
                if (!model) return { ok: false, text: "Provide model/modelId." };
                patch["brain"] = providerId
                  ? { kind: "provider", providerId, accountId, model }
                  : { ...vs.settings.get().brain, model };
              }
              const updated = vs.settings.update(patch);
              return { ok: true, text: `Updated voice settings (brain=${updated.brain.kind}${"model" in updated.brain && updated.brain.model ? `:${updated.brain.model}` : ""}).` };
            }

            case "get_persona": {
              const asst = this.assistantFor(true);
              if (!asst) return { ok: false, text: "Assistant memory store unavailable." };
              return { ok: true, text: JSON.stringify(asst.store.getProfile(), null, 2) };
            }

            case "update_persona": {
              const asst = this.assistantFor(true);
              if (!asst) return { ok: false, text: "Assistant memory store unavailable." };
              const updated = asst.store.saveProfile(params);
              return { ok: true, text: `Updated assistant persona "${updated.name}".` };
            }

            case "memory_list":
            case "memory_search": {
              const asst = this.assistantFor(true);
              if (!asst) return { ok: false, text: "Assistant memory store unavailable." };
              const query = pStr("query", 300);
              const limit = Math.max(1, Math.min(50, Math.trunc(pNum("limit") ?? 15)));
              const hits = asst.store.list({ ...(query ? { q: query } : {}), limit }).items;
              if (hits.length === 0) return { ok: true, text: query ? `No memories matched "${query}".` : "No saved memories." };
              return { ok: true, text: hits.map((m) => `${m.id.slice(0, 8)} [${m.kind}] ${m.text}`).join("\n") };
            }

            case "memory_save": {
              const asst = this.assistantFor(true);
              if (!asst) return { ok: false, text: "Assistant memory store unavailable." };
              const text = pStr("text", 2000) || pStr("summary", 2000) || pStr("detail", 2000);
              if (!text) return { ok: false, text: "Provide text/summary to save in memory." };
              const res = asst.store.remember({
                kind: "fact",
                text,
                scope: { kind: "global", key: "" },
              });
              return { ok: true, text: `Saved memory ${res.id.slice(0, 8)} (${res.change.type}): ${text}` };
            }

            case "memory_delete": {
              const asst = this.assistantFor(true);
              if (!asst) return { ok: false, text: "Assistant memory store unavailable." };
              const id = pStr("id", 120);
              if (!id) return { ok: false, text: "Provide memory id to delete." };
              const hits = asst.store.list({ limit: 100 }).items;
              const matched = hits.find((m) => m.id === id || m.id.startsWith(id));
              if (!matched) return { ok: false, text: `No memory matched "${id}".` };
              asst.store.forget([matched.id], "assistant");
              return { ok: true, text: `Removed memory ${matched.id.slice(0, 8)}: ${matched.text.slice(0, 120)}` };
            }

            case "research_start": {
              const question = pStr("question", 4000) || pStr("prompt", 4000) || pStr("query", 4000);
              if (!question) return { ok: false, text: "Provide question/prompt for research_start." };
              const settings = this.store.getResearchSettings();
              if (!settings.enabled) return { ok: false, text: "Deep research is switched off in Settings." };
              let targetRes = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!targetRes.ok && targetRes.kind === "ambiguous") {
                return { ok: false, text: targetRes.text };
              }
              if (!targetRes.ok) {
                const proj = pStr("project", 200) ? findProject(pStr("project", 200)) : null;
                const cwd = proj ? proj.cwd : "";
                const def = this.threadProvider(cwd);
                const created = await this.startSession(cwd, this.store.getYoloSettings().enabled ? "allowAll" : undefined, undefined, def.accountId, def.providerId);
                targetRes = resolveSession(String(created["sessionId"]));
              }
              if (!targetRes.ok) return { ok: false, text: "Could not resolve or create target thread for Deep Research." };
              const target = targetRes;
              const thread = this.researchThreadFor(target.session.id);
              if (!thread) return { ok: false, text: "Could not prepare research thread context." };
              const cfgOverrides = typeof params["config"] === "object" && params["config"] !== null ? (params["config"] as Partial<ResearchConfig>) : null;
              const config = resolveResearchConfig(cfgOverrides, settings.config);
              const record = this.store.createResearchRun({
                id: uuidv7(),
                sessionId: target.session.id,
                commandId: uuidv7(),
                question,
                config,
                createdAt: nowIso(),
              });
              this.store.updateSession(target.session.id, { activityAt: nowIso() });
              this.researchJobs.start(record, thread);
              this.setFocusedUiContext({ sessionId: target.session.id, project: target.project.cwd || null });
              this.emitAppControl({ kind: "open_thread", sessionId: target.session.id, projectCwd: target.project.cwd || null });
              return { ok: true, text: `Started Deep Research run ${record.id.slice(0, 8)} in "${target.projectName}": "${question.slice(0, 100)}".` };
            }

            case "research_status": {
              const resolved = resolveSession(pStr("thread", 200) || pStr("sessionId", 120), pStr("project", 200));
              if (!resolved.ok && resolved.kind === "ambiguous") return { ok: false, text: resolved.text };
              const runs = resolved.ok ? this.store.listResearchRuns(resolved.session.id) : [];
              if (runs.length === 0) return { ok: true, text: "No Deep Research runs found for that thread." };
              return {
                ok: true,
                text: runs
                  .slice(-5)
                  .map((r) => `${r.id.slice(0, 8)} [${r.status}] "${r.question.slice(0, 90)}"`)
                  .join("\n"),
              };
            }

            case "research_stop": {
              const runId = pStr("runId", 120);
              if (!runId) return { ok: false, text: "Provide runId to stop." };
              this.researchJobs.stop(runId, true);
              return { ok: true, text: `Stopped research run ${runId.slice(0, 8)}.` };
            }

            case "list_tasks":
            case "task_status":
            case "create_task":
            case "start_task":
            case "extend_task":
            case "extend_task_budget":
            case "pause_task":
            case "resume_task":
            case "unblock_task":
            case "retry_task":
            case "confirm_task":
            case "cancel_task": {
              const asst = this.assistantFor(true);
              if (!asst) return { ok: false, text: "Assistant store unavailable." };
              const executive = asst.executive;

              if (action === "list_tasks") {
                const rawFilter = pStr("filter", 20).toLowerCase();
                const filter = rawFilter === "done" ? "done" : rawFilter === "active" ? "active" : "all";
                const all = asst.tasks.list(filter, 30);
                const tasks = rawFilter === "blocked" ? all.filter((t) => t.status === "blocked") : all;
                if (tasks.length === 0) return { ok: true, text: rawFilter === "blocked" ? "No blocked background tasks." : "No background tasks." };
                return {
                  ok: true,
                  text: tasks
                    .map((t) => {
                      const minsUsed = Math.max(0, Math.round(asst.tasks.elapsedMs(t.id) / 60_000));
                      return `${t.id.slice(0, 8)} | ${t.status} | ${t.title} | budget=${t.turnsUsed}/${t.maxTurns} turns, ${minsUsed}/${t.maxMinutes}m${t.reason ? ` | ${t.reason.slice(0, 120)}` : ""}`;
                    })
                    .join("\n"),
                };
              }

              if (action === "create_task" || action === "start_task") {
                if (!executive) return { ok: false, text: "Background task executive is not active on this server." };
                const goal = pStr("goal", 4000) || pStr("prompt", 4000) || pStr("description", 4000);
                if (!goal) return { ok: false, text: "Provide goal for create_task." };
                const projQuery = pStr("project", 200);
                const proj = projQuery ? findProject(projQuery) : null;
                if (projQuery && !proj) return { ok: false, text: `No project matched "${projQuery}".` };
                const cwd = proj ? proj.cwd : null;
                const allowWrites = pBool("allowWrites") === true;
                const title = pStr("title", 120);
                const profile = asst.store.getProfile();
                const effectiveProfile =
                  allowWrites && context.isPreAuthorized && !profile.policy.allowProjectWrites
                    ? { ...profile, policy: { ...profile.policy, allowProjectWrites: true } }
                    : profile;
                const spec = parseTaskSpec(
                  { goal, cwd, allowWrites, ...(title ? { title } : {}) },
                  effectiveProfile,
                  (c) => asst.projectKey(c),
                  { allowGeneral: !allowWrites },
                );
                if (allowWrites && !context.isPreAuthorized) {
                  const proposed = executive.propose(spec);
                  this.voiceService?.hub.emit({ taskId: proposed.id });
                  return {
                    ok: true,
                    text: `Proposed write task "${proposed.title}" (${proposed.id.slice(0, 8)}). Waiting for user approval on screen before running.`,
                  };
                }
                const created = executive.create({ ...spec, origin: "user" });
                this.voiceService?.hub.emit({ taskId: created.id });
                return {
                  ok: true,
                  text: `Started background task "${created.title}" (${created.id.slice(0, 8)}, status=${created.status}${proj ? `, project=${proj.name}` : ""}).`,
                };
              }

              const ref = pStr("id", 120) || pStr("taskId", 120) || pStr("query", 120);
              const all = asst.tasks.list("all", 60);
              const isMutatingTaskAction = action !== "task_status";
              if (!ref) {
                if (all.length === 0) return { ok: false, text: "No background tasks found." };
                if (isMutatingTaskAction) {
                  const list = all.slice(0, 6).map((t) => `- ${t.id.slice(0, 8)} [${t.status}] "${t.title}"`).join("\n");
                  return {
                    ok: false,
                    text: `Specify which background task to ${action.replace(/_/g, " ")} by id or title (refusing to guess an unrelated task):\n${list}`,
                  };
                }
                if (all.length > 1) {
                  const activeOnly = all.filter((t) => t.status === "running" || t.status === "blocked" || t.status === "paused" || t.status === "waiting");
                  if (activeOnly.length !== 1) {
                    const list = all.slice(0, 6).map((t) => `- ${t.id.slice(0, 8)} [${t.status}] "${t.title}"`).join("\n");
                    return { ok: false, text: `More than one background task exists. Specify which task:\n${list}` };
                  }
                }
              }
              let task: (typeof all)[number] | null = null;
              if (ref) {
                const refLow = ref.toLowerCase();
                const exactOrPrefix = all.filter((t) => t.id === ref || t.id.startsWith(ref));
                if (exactOrPrefix.length === 1) {
                  task = exactOrPrefix[0] ?? null;
                } else {
                  const subMatches = all.filter((t) => t.title.toLowerCase().includes(refLow));
                  if (subMatches.length === 1) {
                    task = subMatches[0] ?? null;
                  } else if (subMatches.length > 1) {
                    const list = subMatches.slice(0, 5).map((t) => `- ${t.id.slice(0, 8)} [${t.status}] "${t.title}"`).join("\n");
                    return { ok: false, text: `More than one background task matches "${ref}". Specify by id or full title:\n${list}` };
                  } else {
                    task = resolveProjectFuzzy(
                      all.map((t) => ({ ...t, name: t.title })),
                      ref,
                    );
                  }
                }
              } else {
                const activeOnly = all.filter((t) => t.status === "running" || t.status === "blocked" || t.status === "paused" || t.status === "waiting");
                task = (activeOnly.length === 1 ? activeOnly[0] : all[0]) ?? null;
              }
              if (!task) {
                if (ref) {
                  const threadCheck = resolveThreadReference(this.buildHarnessThreads(effectiveFocusedId), ref, {
                    focusedThreadId: effectiveFocusedId,
                  });
                  if (threadCheck.kind === "resolved") {
                    return {
                      ok: false,
                      text: `No background task matched "${ref}". Note: "${threadCheck.thread.title}" (${threadCheck.thread.id.slice(0, 8)}, ${threadCheck.thread.project}, ${threadCheck.thread.state}) is a chat thread, not a background task — use read_thread to inspect it.`,
                    };
                  }
                  if (threadCheck.kind === "ambiguous" && threadCheck.candidates.length > 0) {
                    const names = threadCheck.candidates.slice(0, 3).map((c) => `${c.id.slice(0, 8)} "${c.title.slice(0, 45)}" (${c.project}, ${c.state})`).join("; ");
                    return {
                      ok: false,
                      text: `No background task matched "${ref}". Note: "${ref}" matches chat threads (${names}), not a background task — use list_threads or read_thread to inspect them.`,
                    };
                  }
                }
                return { ok: false, text: ref ? `No task matched "${ref}".` : "No background tasks found." };
              }

              if (action === "task_status") {
                const steps = asst.tasks.steps(task.id);
                const minsUsed = Math.max(0, Math.round(asst.tasks.elapsedMs(task.id) / 60_000));
                const stepLines =
                  steps.length > 0
                    ? `\nSteps:\n${steps.map((s) => `- [${s.status}] ${s.title}${s.evidence ? `: ${s.evidence.slice(0, 120)}` : ""}`).join("\n")}`
                    : "";
                return {
                  ok: true,
                  text: `${task.title} (${task.id.slice(0, 8)}) — status=${task.status} · budget=${task.turnsUsed}/${task.maxTurns} turns, ${minsUsed}/${task.maxMinutes}m${task.reason ? ` · ${task.reason}` : ""}${stepLines}${task.result ? `\nResult:\n${task.result.slice(0, 1000)}` : ""}`,
                };
              }

              if (action === "extend_task" || action === "extend_task_budget") {
                if (!executive) return { ok: false, text: "Background task executive is not active." };
                const policy = asst.store.getProfile().policy;
                const maxAddTurns = Math.max(0, policy.maxTurnsPerTask * 2 - task.maxTurns);
                const maxAddMinutes = Math.max(0, policy.maxMinutesPerTask * 2 - task.maxMinutes);
                const explicitTurns = pNum("turns");
                const explicitMinutes = pNum("minutes");
                let addTurns = explicitTurns !== undefined ? Math.max(0, Math.floor(explicitTurns)) : 0;
                let addMinutes = explicitMinutes !== undefined ? Math.max(0, Math.floor(explicitMinutes)) : 0;
                if (explicitTurns === undefined && explicitMinutes === undefined) {
                  addMinutes = Math.min(30, maxAddMinutes);
                  addTurns = Math.min(10, maxAddTurns);
                  if (addMinutes === 0 && addTurns === 0) {
                    return {
                      ok: false,
                      text: `Task "${task.title}" (${task.id.slice(0, 8)}) is already at maximum extendable budget (${task.maxTurns}/${policy.maxTurnsPerTask * 2} turns, ${task.maxMinutes}/${policy.maxMinutesPerTask * 2}m).`,
                    };
                  }
                }
                const runExtend = async (): Promise<string> => {
                  const updated = executive.extend(task.id, addTurns, addMinutes);
                  this.voiceService?.hub.emit({ taskId: updated.id });
                  return `Extended task "${updated.title}" (${updated.id.slice(0, 8)}) by +${addTurns} turns / +${addMinutes} min -> status=${updated.status}, new budget=${updated.maxTurns} turns / ${updated.maxMinutes}m.`;
                };
                if (!context.isPreAuthorized) {
                  return await requireAuthForDestructive(
                    `Extend budget for task "${task.title}"`,
                    `+${addTurns} turns, +${addMinutes} minutes (currently ${task.status}${task.reason ? `: ${task.reason}` : ""})`,
                    context.turn,
                    false,
                    runExtend,
                  );
                }
                return { ok: true, text: await runExtend() };
              }

              if (action === "pause_task") {
                if (!executive) return { ok: false, text: "Background task executive is not active." };
                const updated = executive.pause(task.id);
                this.voiceService?.hub.emit({ taskId: updated.id });
                return { ok: true, text: `Paused task "${updated.title}" (${updated.id.slice(0, 8)}).` };
              }

              if (action === "resume_task" || action === "unblock_task") {
                if (!executive) return { ok: false, text: "Background task executive is not active." };
                if (awaitsApproval(task)) {
                  return {
                    ok: false,
                    text: `Task "${task.title}" is a write proposal waiting for explicit user approval on screen and cannot be resumed automatically.`,
                  };
                }
                if (task.status === "blocked" && /budget/i.test(task.reason)) {
                  const policy = asst.store.getProfile().policy;
                  const addMinutes = Math.min(30, Math.max(0, policy.maxMinutesPerTask * 2 - task.maxMinutes));
                  const addTurns = Math.min(10, Math.max(0, policy.maxTurnsPerTask * 2 - task.maxTurns));
                  if (addMinutes === 0 && addTurns === 0) {
                    return {
                      ok: false,
                      text: `Task "${task.title}" is blocked on budget and already at the maximum extendable ceiling (${task.maxTurns} turns / ${task.maxMinutes}m).`,
                    };
                  }
                  const doUnblockBudget = async (): Promise<string> => {
                    const updated = executive.extend(task.id, addTurns, addMinutes);
                    this.voiceService?.hub.emit({ taskId: updated.id });
                    return `Extended budget (+${addTurns} turns, +${addMinutes}m) and resumed blocked task "${updated.title}" (${updated.id.slice(0, 8)}) -> status=${updated.status}.`;
                  };
                  if (!context.isPreAuthorized) {
                    return await requireAuthForDestructive(
                      `Extend budget & resume "${task.title}"`,
                      `+${addTurns} turns, +${addMinutes} min (${task.reason})`,
                      context.turn,
                      false,
                      doUnblockBudget,
                    );
                  }
                  return { ok: true, text: await doUnblockBudget() };
                }
                if (task.status === "blocked" || task.status === "failed") {
                  const updated = executive.retry(task.id);
                  this.voiceService?.hub.emit({ taskId: updated.id });
                  return { ok: true, text: `Re-queued ${task.status} task "${updated.title}" (${updated.id.slice(0, 8)}) -> status=${updated.status}.` };
                }
                const updated = executive.resume(task.id);
                this.voiceService?.hub.emit({ taskId: updated.id });
                return { ok: true, text: `Resumed task "${updated.title}" (${updated.id.slice(0, 8)}) -> status=${updated.status}.` };
              }

              if (action === "retry_task") {
                if (!executive) return { ok: false, text: "Background task executive is not active." };
                const updated = executive.retry(task.id);
                this.voiceService?.hub.emit({ taskId: updated.id });
                return { ok: true, text: `Retrying task "${updated.title}" (${updated.id.slice(0, 8)}) -> status=${updated.status}.` };
              }

              if (action === "confirm_task") {
                if (!executive) return { ok: false, text: "Background task executive is not active." };
                return await requireAuthForDestructive(
                  `Confirm unverified task "${task.title}"`,
                  `Marks "${task.title}" (${task.id.slice(0, 8)}) as completed.`,
                  context.turn,
                  context.isPreAuthorized,
                  async () => {
                    const updated = executive.confirm(task.id);
                    this.voiceService?.hub.emit({ taskId: updated.id });
                    return `Confirmed task "${updated.title}" (${updated.id.slice(0, 8)}) as completed.`;
                  },
                );
              }

              if (action === "cancel_task") {
                if (executive) {
                  await executive.cancel(task.id, "Cancelled via assistant control.");
                } else {
                  asst.tasks.setStatus(task.id, "cancelled", "Cancelled via assistant control.");
                }
                this.voiceService?.hub.emit({ taskId: task.id });
                return { ok: true, text: `Cancelled task "${task.title}" (${task.id.slice(0, 8)}).` };
              }
              return { ok: false, text: `Unhandled task action "${action}".` };
            }

            case "list_authorizations": {
              const pending = this.authorizationsFor().list();
              if (pending.length === 0) return { ok: true, text: "No pending authorization requests." };
              return { ok: true, text: pending.map((a) => `${a.id.slice(0, 8)} | ${a.title} | ${a.detail}`).join("\n") };
            }

            case "decide_authorization": {
              // Security invariant: never let the model self-approve its own queued authorization prompt.
              const allow = pBool("allow") !== false;
              if (allow) {
                return {
                  ok: false,
                  text: 'Cannot self-approve authorization requests. Ask the user to click Allow on screen or say "go ahead".',
                };
              }
              const hub = this.authorizationsFor();
              const id = pStr("id", 120) || hub.current()?.id || "";
              if (!id) return { ok: false, text: "No pending authorization request." };
              const res = await hub.decide(id, false);
              return { ok: res.ok, text: res.message };
            }

            case "usage": {
              const u = await this.harnessReader().usage();
              if (!u) return { ok: true, text: "No plan usage has been read yet." };
              return { ok: true, text: `Plan ${u.tier}: 5h=${u.windowPercent ?? "?"}%, weekly=${u.weeklyPercent ?? "?"}%.` };
            }

            default:
              return { ok: false, text: `Unknown ancilla_control action "${rawAction}".` };
          }
        } catch (err) {
          return { ok: false, text: errorInfo(err).message };
        }
      },
    };
  }

  /**
   * What the task executive uses of this server: it opens threads and sends prompts through the same paths a person's
   * clicks do, so a task is an ordinary visible thread whose approvals reach the user like any other.
   */
  private assistantHost(): ExecutiveHost {
    const yolo = (): boolean => {
      try {
        return this.store.getYoloSettings().enabled;
      } catch {
        return false;
      }
    };
    const taskProvider = (cwd: string, account: string | null, worker?: import("./assistant/tasks.js").TaskWorker | null) => {
      if (worker) return { providerId: worker.providerId, accountId: worker.accountId, modelId: worker.modelId };
      const profile = this.assistantFor(false)?.store.getProfile().model;
      const defaults = profile?.providerId
        ? { providerId: this.normalizeProviderId(profile.providerId), accountId: profile.accountId }
        : this.threadProvider(cwd);
      const modelId = profile?.providerId
        ? profile.modelId
        : this.sanitizeModelForProvider(profile?.modelId, defaults.providerId);
      return { ...defaults, accountId: account ?? defaults.accountId, modelId };
    };
    const describeTaskApproval = (sessionId: string, params: Record<string, unknown>): { title: string; detail: string; allowLabel: string } => {
      const threadTitle = this.store.findSession(sessionId)?.session.title?.trim() ?? "";
      const prefix = threadTitle ? `${threadTitle}: ` : "";
      const info = approvalSubjectOf(params);
      const subject = asRecord(params["subject"]);
      const cmd = str(subject?.["command"]) ?? str(params["command"]);
      if (cmd) return { title: `${prefix}Allow command`, detail: cmd.slice(0, 220), allowLabel: "Allow" };
      const path = str(subject?.["path"]) ?? str(subject?.["filePath"]) ?? str(params["path"]);
      if (path) return { title: `${prefix}Allow ${info.kind === "fileWrite" ? "file write" : "file access"}`, detail: path.slice(0, 220), allowLabel: "Allow" };
      const host = str(subject?.["host"]) ?? str(subject?.["url"]) ?? str(params["url"]);
      if (host) return { title: `${prefix}Allow network access`, detail: host.slice(0, 220), allowLabel: "Allow" };
      return {
        title: `${prefix}${info.toolName ? `Allow ${info.toolName}` : "Allow action"}`,
        detail: str(params["reason"]) ?? str(subject?.["description"]) ?? info.kind,
        allowLabel: "Allow",
      };
    };
    return {
      now: () => Date.now(),
      projectKey: (cwd) => normalizeCwd(cwd),
      providerLabel: (cwd, account, worker) => {
        const selection = taskProvider(cwd ? normalizeCwd(cwd) : "", account ?? null, worker);
        return this.hostProviderName(selection.providerId);
      },
      hostAvailable: async (cwd, account, worker) => {
        try {
          const norm = normalizeCwd(cwd);
          if (!worker && !this.assistantFor(false)?.store.getProfile().model?.providerId) {
            await this.resolveDefaultThreadProvider();
          }
          const selection = taskProvider(norm, account, worker);
          if (worker) {
            await this.validateProviderAccount(worker.providerId, worker.accountId);
            const record = worker.accountId ? this.store.getProviderAccount(worker.accountId) : null;
            if (record && (worker.modelId === "ancilla-inkling" || worker.modelId === "ancilla-qwen38-nariq-25")) {
              const url = new URL(record.apiBaseUrl ?? "");
              if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return { ok: false, reason: "The local worker needs a loopback endpoint" };
              url.pathname = url.pathname.replace(/\/+$/, "") + "/models";
              const reply = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: "error" });
              if (!reply.ok) return { ok: false, reason: `Its model server returned HTTP ${reply.status}` };
              const listed = await reply.json() as { data?: { id?: string }[] };
              if (!listed.data?.some((model) => model.id === worker.modelId)) return { ok: false, reason: "Its model server does not have this model" };
            }
          }
          if (norm) await this.hostFor(norm, selection.accountId, selection.providerId);
          else await this.validateProviderAccount(selection.providerId, selection.accountId);
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: errorInfo(error).message };
        }
      },
      startSession: async ({ cwd, account, title, modelId, worker, allowWrites }) => {
        const norm = normalizeCwd(cwd);
        if (!worker && !this.assistantFor(false)?.store.getProfile().model?.providerId) {
          await this.resolveDefaultThreadProvider();
        }
        const selection = taskProvider(norm, account, worker);
        const safeModelId = this.sanitizeModelForProvider(modelId ?? selection.modelId, selection.providerId);
        const approvalMode = worker?.providerId === "api" && !allowWrites ? "denyUnmatched" : yolo() ? "allowAll" : undefined;
        const created = await this.startSession(norm, approvalMode, safeModelId ?? undefined, selection.accountId, selection.providerId);
        const sessionId = String(created["sessionId"]);
        try {
          this.store.updateSession(sessionId, { title, titleSource: "user" });
        } catch (error) {
          this.log(`a task's thread could not be named: ${errorInfo(error).message}`);
        }
        return { sessionId };
      },
      openSession: async (sessionId) => {
        const found = this.store.findSession(sessionId);
        if (!found) return false;
        const managed = await this.hostForSession(sessionId);
        // A host of this server that has held the thread since it was made or opened has it loaded.
        if (this.sessionHosts.get(sessionId) === managed.key && this.hosts.get(managed.key) === managed) {
          if (yolo()) await this.applyApprovalMode(managed.manager, sessionId, "allowAll").catch(() => undefined);
          return true;
        }
        if (!this.mayLoadUnloaded(sessionId, managed)) return false;
        try {
          // What opening the thread on the screen does to load it, without reading its transcript.
          const reply = asRecord(await managed.manager.resumeSession(sessionId, true));
          if (this.hosts.get(managed.key) === managed) this.sessionHosts.set(sessionId, managed.key);
          this.liveFor(sessionId).readOnlyReason = null;
          const restored = await this.restoreChosenModel(
            managed.manager,
            sessionId,
            found.session.chosenModelId ?? null,
            asRecord(reply?.["session"]),
          );
          const resumedModel = restored ? str(restored["modelId"]) : null;
          if (resumedModel && !found.session.modelId) {
            try {
              this.store.updateSession(sessionId, { modelId: resumedModel });
            } catch {
              // Best-effort sync of host-reported model onto session record.
            }
          }
          if (yolo()) await this.applyApprovalMode(managed.manager, sessionId, "allowAll").catch(() => undefined);
          return true;
        } catch (error) {
          // Only a thread that is gone, or that another Muse client holds, cannot be used; a host that cannot be reached is an error.
          const info = errorInfo(error);
          if (info.kind === "sessionInUse" || info.kind === "sessionNotFound") {
            this.log(`the thread ${sessionId} of a call could not be loaded on ${managed.key}: ${info.message}`);
            return false;
          }
          throw error;
        }
      },
      setModel: async (sessionId, modelId) => {
        // A thread that is on the model already is left as it is: a switch is a request to Muse and a note in the thread.
        if (this.store.findSession(sessionId)?.session.modelId === modelId) return;
        await this.setThreadModel(sessionId, { modelId });
      },
      startTurn: async ({ sessionId, text, displayText }) => {
        const managed = await this.hostForSession(sessionId);
        if (yolo()) {
          await this.applyApprovalMode(managed.manager, sessionId, "allowAll").catch(() => undefined);
        }
        this.wake(sessionId);
        const live = this.liveFor(sessionId);
        const sentAtRevision = ++live.activityRevision;
        let ack;
        try {
          ack = await managed.manager.sendTurn(sessionId, text, { displayText });
        } catch (error) {
          // A refusal is a plain failure. Anything that may have reached Muse before it failed is ambiguous.
          const info = errorInfo(error);
          if (/timed? ?out|timeout|aborted|socket|ECONNRESET|EPIPE/i.test(info.message) && info.status >= 500) {
            throw new AmbiguousStartError(info.message);
          }
          // The kind goes with it, so that a call can tell a thread its host does not hold from any other refusal.
          throw Object.assign(new Error(info.message), { kind: info.kind });
        }
        if (!ack.turnId) {
          throw new AmbiguousStartError(`${this.hostProviderName(managed.providerId)} accepted the prompt but named no turn`);
        }
        this.afterTurnAccepted(sessionId, managed, ack, live, sentAtRevision);
        return { turnId: ack.turnId };
      },
      interruptTurn: async (sessionId, turnId) => {
        const manager = await this.managerForSession(sessionId);
        await manager.interruptTurn(sessionId, turnId, false);
      },
      turnState: async (sessionId, turnId) => {
        const status = this.store.turnStatus(turnId, sessionId);
        if (status === null) return "absent";
        if (status === "running") return "running";
        if (status === "completed") return "completed";
        if (status === "failed") return "failed";
        if (status === "cancelled" || status === "interrupted") return "interrupted";
        return "unknown";
      },
      readProjectFile: async (cwd, relPath) => {
        if (!cwd) return { exists: false, text: null, size: 0 };
        const root = await this.workspaceRootFor(normalizeCwd(cwd));
        try {
          const file = await readProjectFile(root, root, relPath);
          if (file.truncated) {
            throw new Error(`${relPath} is too large to check`);
          }
          return { exists: true, text: file.content ?? null, size: file.size };
        } catch (error) {
          if (error instanceof FileError && error.status === 404) {
            return { exists: false, text: null, size: 0 };
          }
          throw error;
        }
      },
      needsUser: (sessionId) => {
        const live = this.live.get(sessionId);
        return Boolean(live && (live.pendingApprovals.size > 0 || live.pendingInputs.size > 0));
      },
      watch: (sessionId, handler) =>
        this.onSessionNotification(sessionId, (method, params) => {
          if (method === "approval/requested") {
            const approvalId = str(params["approvalId"]);
            const turnId = str(params["turnId"]) ?? "";
            if (approvalId) {
              if (yolo()) {
                const planned = planApproval(params, true, "");
                void this.managerForSession(sessionId)
                  .then((manager) =>
                    manager.decideApproval({
                      sessionId,
                      approvalId,
                      requirementId: planned ? planned.requirementId : (params["currentRequirementId"] ?? params["requirementId"] ?? null),
                      choiceId: planned ? planned.choiceId : "allow_once",
                      feedback: null,
                    }),
                  )
                  .catch(() => undefined);
              } else {
                const desc = describeTaskApproval(sessionId, params);
                this.authorizationsFor().request({
                  id: `muse_${approvalId}`,
                  kind: "muse-approval",
                  title: desc.title,
                  detail: desc.detail,
                  allowLabel: desc.allowLabel,
                  denyLabel: "Deny",
                  createdTurn: 0,
                  inFlightMuse: true,
                  onDecide: async (allow) => {
                    const manager = await this.managerForSession(sessionId);
                    const planned = planApproval(params, allow, allow ? "" : "Denied by user during voice call.");
                    try {
                      await manager.decideApproval({
                        sessionId,
                        approvalId,
                        requirementId: planned ? planned.requirementId : (params["currentRequirementId"] ?? params["requirementId"] ?? null),
                        choiceId: planned ? planned.choiceId : allow ? "allow_once" : "deny_once",
                        feedback: planned ? planned.feedback : null,
                      });
                      return { ok: true, message: allow ? "Approved in task thread." : "Denied." };
                    } catch (error) {
                      if (!allow) {
                        await manager.interruptTurn(sessionId, turnId || undefined, false).catch(() => undefined);
                        return { ok: true, message: "Denied." };
                      }
                      return { ok: false, message: errorInfo(error).message };
                    }
                  },
                });
              }
            }
          } else if (method === "approval/resolved") {
            const approvalId = str(params["approvalId"]);
            if (approvalId) this.authorizationsFor().cancel(`muse_${approvalId}`);
          }
          handler(method, params);
        }),
      log: (line) => this.log(line),
    };
  }

  private readonly assistantAccess = {
    workers: () => voiceWorkers(this.store.listProviderAccounts(), this.store.listSessionModelSelections()),
    get: (create: boolean): AssistantService | null => this.assistantFor(create),
    unavailable: (): string | null => this.assistantUnavailable,
  };

  private sendAssistant(res: ServerResponse, reply: AssistantReply): void {
    if (reply.download) {
      const text = JSON.stringify(reply.body, null, 2);
      res.writeHead(reply.status, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${reply.download.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
        "cache-control": "no-store",
        ...FRAME_HEADERS,
      });
      res.end(text);
      return;
    }
    this.json(res, reply.status, reply.body);
  }

  /** What the assistant needs to know about the thread a message belongs to: its project and the account it runs under. */
  private assistantScope(sessionId: string): { project: string | null; account: string | null } {
    const found = this.store.findSession(sessionId);
    return { project: found?.cwd && !found.session.generalWorkspace ? normalizeCwd(found.cwd) : null, account: found?.session.accountId ?? null };
  }

  async listen(): Promise<{ port: number; host: string }> {
    const cloudRefusal = validateCloudStartup({
      cloudMode: this.options.cloudMode === true,
      requireMasterKey: this.options.requireMasterKey === true,
      allowNonLoopbackCloud: this.options.allowNonLoopbackCloud === true,
      host: this.options.host,
      token: this.options.token ?? null,
      hasMasterKey: this.masterKey !== null,
      ...(this.options.tunnel ? { tunnel: this.options.tunnel } : {}),
    });
    if (cloudRefusal) {
      throw new Error(cloudRefusal);
    }
    // This server can run commands in the user's projects. Reaching it from the network takes a credential, and
    // nothing here would notice a missing one later, so the refusal comes before anything is bound, and before any
    // wait on the folder's lock.
    if (!this.options.token && !isLoopbackBind(this.options.host)) {
      throw new Error(
        `Refusing to listen on ${this.options.host || "every interface"}: that address can be reached from other machines, and this server can run commands in your projects. Pass --token <value> (a long random string), or leave --host out to listen on 127.0.0.1 only.`,
      );
    }
    if (this.ownerLock.state === "contended") {
      // Another server's record was there at the claim. A live owner ends this start here (`DataDirOwnedError`); one
      // that is closing or booting is waited for, within the boot budget; a dead one is taken over. Only then is the
      // store opened: nothing of the folder was touched so far.
      await this.ownerLock.resolve({ signal: this.shutdownSignal.signal, budgetMs: Math.min(this.ownerDeps.waitMs, this.bootRemaining()) });
      if (this.closed) {
        throw new Error("the server was closed before it listened");
      }
      this.openStore();
    }
    await this.bind();
    const listenAddr = this.server.address();
    const boundPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : this.options.port;
    this.ownerLock.setPort(boundPort);
    this.localRuntime?.setOwnerPort?.(boundPort);
    // Only now, holding the port, is this the server whose data this is: what the last process left in flight is
    // marked interrupted here (a Resume will act on them), and the turns it left running are of unknown fate.
    // Each sweep on its own, and each waits out a database another process has locked: one that cannot be done does not
    // take the other with it. The ready line waits for both, so with the database locked throughout that is about
    // twice the sum of the waits whatever the number of rows (each sweep stops at the first row the lock refuses),
    // cut short when the boot budget is spent: what is left is marked at the next start.
    const signal = AbortSignal.any([this.shutdownSignal.signal, this.bootBudget.signal]);
    try {
      this.researchInterruptedAtBoot = (
        await this.researchJobs.sweepInterruptedOnBoot(this.options.bootSweepRetryMs, signal, (ms, cut) => this.bootWait(ms, cut))
      ).length;
    } catch (error) {
      this.log(`the research sweep at boot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      this.orchestratorJobs.sweepInterruptedOnBoot();
    } catch (error) {
      this.log(`the orchestrator sweep at boot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.sweepTurnsAtBoot(signal);
    // Only now may the assistant open: the sweep above marked the turns the last process left running as unknown, which
    // is what its tasks are reconciled against. One that was never switched on has no file, and nothing opens.
    this.assistantReady = true;
    if (!this.closed) {
      this.assistantFor(false);
    }
    // In cloud mode, eagerly initialize connectors so the independent GCE worker reaper starts immediately
    // on boot/restart and /api/cloud/status reports GCE policy and active worker leases right away.
    if (!this.closed && this.options.cloudMode && this.options.dataDir !== ":memory:") {
      this.connectorsFor();
    }
    if (
      !this.closed &&
      !this.options.cloudMode &&
      this.options.dataDir !== ":memory:" &&
      existsSync(join(this.options.dataDir, "cloud-sync.json"))
    ) {
      this.cloudSyncFor().startAutoSyncIfConfigured();
    }
    // Restore the watcher for this app session if the user left Watch on.
    if (!this.closed && !this.options.cloudMode && this.options.dataDir !== ":memory:") {
      try {
        await this.sentinelHostFor().start();
      } catch (error) {
        // A Sentinel that cannot open its history must not keep the server from starting.
        this.log(`sentinel: it could not start: ${error instanceof Error ? error.message : String(error)}`);
        this.sentinelHost?.close();
        this.sentinelHost = null;
      }
    }
    // A server that was closed while it swept has nothing to schedule.
    if (!this.closed) {
      // No sweep at startup: which threads are busy in other Muse clients is only known after discovery.
      this.settleTimer = setInterval(() => this.autoSettle(), AUTO_SETTLE_SWEEP_MS);
      this.settleTimer.unref?.();
    }
    if (!this.closed && this.options.companionTls !== false && (this.options.companionTls === true
      || this.options.companionTlsPort !== undefined || this.companionTlsStore.rememberedPort() !== undefined)) {
      try {
        await this.ensureCompanionTls();
      } catch (error) {
        this.log(`companion tls failed to start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const initTunnelMode: TunnelMode | undefined =
      this.options.tunnel ?? (this.options.remoteUrl ? "external" : undefined);
    if (!this.closed && initTunnelMode && initTunnelMode !== "off") {
      try {
        await this.companionTunnel.start({
          mode: initTunnelMode,
          localPort: boundPort,
          ...(this.options.remoteUrl ? { remoteUrl: this.options.remoteUrl } : {}),
        });
      } catch (error) {
        this.log(`companion tunnel failed to start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!this.closed && !this.options.cloudMode && this.options.dataDir !== ":memory:") {
      const warmPort = boundPort;
      const warmTunnel = this.companionTunnel.snapshot();
      void this.meshCache
        .getInfo({
          version: ANCILLA_VERSION,
          localPort: warmPort,
          ...(warmTunnel.remoteUrl ? { currentRemoteUrl: warmTunnel.remoteUrl } : {}),
          backendApiKeys: readMeshBackendConfig(this.options.dataDir).backendApiKeys,
          ...(this.localRuntime ? { localRuntime: this.localRuntime } : {}),
          verifier: this.tailscaleIdentity,
        })
        .catch(() => undefined);
      this.meshSyncTimer = setTimeout(() => {
        this.meshSyncTimer = null;
        void this.syncTailnetMeshProviders().catch(() => undefined);
      }, 1500);
      this.meshSyncTimer.unref?.();
    }
    if (!this.closed && !this.options.cloudMode) {
      this.fleetPoller?.start();
    }
    return { port: boundPort, host: this.options.host };
  }

  private async ensureCompanionTls(): Promise<{ tlsPort?: number; certPinSha256?: string }> {
    return this.tlsStarting ??= this.openCompanionTls().finally(() => { this.tlsStarting = undefined; });
  }

  private async openCompanionTls(): Promise<{ tlsPort?: number; certPinSha256?: string }> {
    if (this.closed || this.options.companionTls === false) {
      return {
        ...(this.tlsBoundPort !== null ? { tlsPort: this.tlsBoundPort } : {}),
        ...(this.tlsCertPinSha256 ? { certPinSha256: this.tlsCertPinSha256 } : {}),
      };
    }
    const lanIps = discoverLanIpv4();
    const { identity, rotatedCert } = this.companionTlsStore.ensureIdentity(lanIps);
    this.tlsCertPinSha256 = identity.certPinSha256;

    if (this.tlsServer) {
      if (rotatedCert) {
        this.tlsServer.setSecureContext({ key: identity.keyPem, cert: identity.certPem });
      }
      return {
        ...(this.tlsBoundPort !== null ? { tlsPort: this.tlsBoundPort } : {}),
        certPinSha256: identity.certPinSha256,
      };
    }

    const tlsServer = createHttpsServer(
      { key: identity.keyPem, cert: identity.certPem },
      (req, res) => {
        void this.route(req, res, { isCompanionTls: true }).catch((err) => this.fail(res, 500, String(err)));
      },
    );
    tlsServer.on("upgrade", (req, socket, head) => {
      void this.upgrade(req, socket, head, { isCompanionTls: true }).catch(() => undefined);
    });

    const requestedPort = this.options.companionTlsPort ?? this.companionTlsStore.rememberedPort() ?? 0;
    const tlsHost = this.options.companionTlsHost ?? "0.0.0.0";
    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => reject(err);
        tlsServer.once("error", onErr);
        tlsServer.listen(requestedPort, tlsHost, () => {
          tlsServer.off("error", onErr);
          resolve();
        });
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && requestedPort !== 0) {
        await new Promise<void>((resolve, reject) => {
          const onErr = (err: Error) => reject(err);
          tlsServer.once("error", onErr);
          tlsServer.listen(0, tlsHost, () => {
            tlsServer.off("error", onErr);
            resolve();
          });
        });
      } else {
        throw error;
      }
    }

    const addr = tlsServer.address();
    const boundTlsPort = typeof addr === "object" && addr ? addr.port : requestedPort;
    this.tlsServer = tlsServer;
    this.tlsBoundPort = boundTlsPort;
    if (this.options.companionTls === undefined && this.options.companionTlsPort === undefined) {
      try {
        this.companionTlsStore.rememberPort(boundTlsPort);
      } catch {
        this.log("Could not save the companion LAN port for the next launch.");
      }
    }
    this.log(`companion LAN TLS listening on https://${tlsHost}:${boundTlsPort}`);

    const mdnsAllowed = this.options.mdns !== false && this.options.dataDir !== ":memory:";
    if (mdnsAllowed && !this.mdnsAdvertiser) {
      const serverId = this.companionDevices.readServerId(this.assistantFor(false)?.store ?? null) ?? this.instanceId;
      const hostLabel = `ancilla-${serverId.slice(-8).replace(/[^a-z0-9-]/gi, "") || "host"}`;
      this.mdnsAdvertiser = new MdnsAdvertiser({
        instanceName: `Ancilla-${serverId.slice(-6)}`,
        hostLabel,
        port: boundTlsPort,
        txt: [`v=1`, `serverId=${serverId}`, `pin=${identity.certPinSha256}`],
        ips: () => discoverLanIpv4(),
        log: (line) => this.log(line),
      });
      this.mdnsAdvertiser.start();
    }

    return { tlsPort: boundTlsPort, certPinSha256: identity.certPinSha256 };
  }

  private async companionConnectivity(): Promise<CompanionConnectivityView> {
    const lanIps = discoverLanIpv4();
    if (this.tlsServer || this.options.companionTls === true) {
      await this.ensureCompanionTls().catch(() => undefined);
    } else if (!this.tlsCertPinSha256 && this.options.companionTls !== false) {
      const { identity } = this.companionTlsStore.ensureIdentity(lanIps);
      this.tlsCertPinSha256 = identity.certPinSha256;
    }
    const tlsPort = this.tlsBoundPort ?? undefined;
    const lanUrls = tlsPort ? lanIps.map((ip) => `https://${ip}:${tlsPort}`) : [];
    const tunnel = this.companionTunnel.snapshot();
    return {
      version: ANCILLA_VERSION,
      lanUrls,
      ...(tlsPort !== undefined ? { tlsPort } : {}),
      ...(this.tlsCertPinSha256 ? { certPinSha256: this.tlsCertPinSha256 } : {}),
      ...(tunnel.remoteUrl ? { remoteUrl: tunnel.remoteUrl } : {}),
      tunnelStatus: tunnel.tunnelStatus,
      tunnelMode: tunnel.mode,
      ...(tunnel.error ? { tunnelError: tunnel.error } : {}),
      serverRole: this.options.cloudMode ? "cloud" : "desktop",
      ...(this.hotspotStartup.readyAt && this.hotspotStartup.enabled ? { hotspotReadyAt: this.hotspotStartup.readyAt } : {}),
    };
  }

  private sanitizeOrchestratorRun(v: OrchestratorRunView): CompanionOrchestratorRunSummary {
    const session = this.store.getSession(v.sessionId);
    const artifactByDispatch = new Map<string, string | null>();
    const artifactIdByDispatch = new Map<string, string>();
    for (const art of v.blackboard ?? []) {
      if (!art || typeof art !== "object") continue;
      if (art.dispatchId && art.verdict) {
        artifactByDispatch.set(art.dispatchId, art.verdict);
      }
      if (art.dispatchId && art.artifactId) {
        artifactIdByDispatch.set(art.dispatchId, art.artifactId);
      }
    }
    const clampUnit = (n: unknown, fallback = 0): number =>
      typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
    const clampNonNegInt = (n: unknown, fallback = 0): number =>
      typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
    const sanitizeId = (raw: unknown): string | null => {
      if (typeof raw !== "string") return null;
      const trimmed = raw.trim().slice(0, 64);
      return trimmed.length > 0 ? trimmed : null;
    };
    const sanitizeIdList = (raw: unknown, maxItems: number): string[] => {
      if (!Array.isArray(raw)) return [];
      const out: string[] = [];
      for (const item of raw) {
        const clean = sanitizeId(item);
        if (clean) {
          out.push(clean);
          if (out.length >= maxItems) break;
        }
      }
      return out;
    };
    const sanitizeRelativePath = (raw: unknown): string | null => {
      if (typeof raw !== "string") return null;
      let clean = raw.trim().replace(/\\/g, "/");
      if (!clean) return null;
      clean = clean
        .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~")
        .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/i, "~");
      if (clean.startsWith("/")) {
        const parts = clean.split("/").filter(Boolean);
        clean = parts.length > 3 ? `.../${parts.slice(-3).join("/")}` : parts.join("/");
      }
      return clean.slice(0, 160) || null;
    };

    const tamperedPaths: string[] = [];
    const rawTamperedPaths = Array.isArray(v.harborSummary?.tamperedPaths)
      ? v.harborSummary.tamperedPaths
      : [];
    for (const p of rawTamperedPaths) {
      const clean = sanitizeRelativePath(p);
      if (clean) {
        tamperedPaths.push(clean);
        if (tamperedPaths.length >= 32) break;
      }
    }

    return {
      runId: v.runId,
      sessionId: v.sessionId,
      sessionTitle: session?.title?.trim() || null,
      status: v.status,
      phase: v.phase,
      prompt: (v.prompt ?? "").slice(0, 400),
      wave: v.wave,
      maxWaves: v.maxWaves,
      topologyName: v.blueprint?.topologyName ?? "Coordinated Team",
      strategy: v.config?.strategy ?? "adaptive",
      lead: {
        displayLabel: v.blueprint?.orchestrator?.displayLabel ?? v.config?.orchestrator?.modelId ?? "Lead",
        providerId: v.blueprint?.orchestrator?.providerId ?? v.config?.orchestrator?.providerId ?? "api",
        locality: v.blueprint?.orchestrator?.locality ?? "cloud",
      },
      executors: (Array.isArray(v.blueprint?.executors) ? v.blueprint.executors : [])
        .filter((ex): ex is NonNullable<typeof ex> => Boolean(ex) && typeof ex === "object")
        .map((ex) => ({
          agentKey: ex.agentKey,
          callsign: ex.callsign,
          displayLabel: ex.displayLabel,
          providerId: ex.providerId,
          locality: ex.locality,
          mode: ex.executionMode,
          hasVision: Boolean(ex.profile?.hasVision),
        })),
      waves: (Array.isArray(v.waves) ? v.waves : [])
        .filter((w): w is NonNullable<typeof w> => Boolean(w) && typeof w === "object")
        .map((w) => ({
          wave: w.wave,
          kind: w.kind,
          goal: typeof w.goal === "string" ? w.goal.slice(0, 200) : "",
          dispatches: (Array.isArray(w.dispatches) ? w.dispatches : [])
            .filter((d): d is NonNullable<typeof d> => Boolean(d) && typeof d === "object")
            .map((d) => ({
              dispatchId: d.dispatchId,
              callsign: d.callsign,
              displayLabel: d.displayLabel,
              mode: d.mode,
              status: d.status,
              activity: typeof d.activity === "string" ? d.activity.slice(0, 180) : null,
              toolCalls: clampNonNegInt(d.toolCalls),
              verdict: artifactByDispatch.get(d.dispatchId) ?? null,
              error: typeof d.error === "string" ? d.error.slice(0, 200) : null,
              artifactId: sanitizeId(d.artifactId) ?? sanitizeId(artifactIdByDispatch.get(d.dispatchId)),
              dependsOnArtifacts: sanitizeIdList(d.dependsOnArtifacts, 16),
              verifyArtifactId: sanitizeId(d.verifyArtifactId),
              abortedStale: Boolean(d.abortedStale),
              outputTokens: clampNonNegInt(d.usage?.outputTokens),
            })),
        })),
      synergiesTriggered: (Array.isArray(v.synergiesTriggered) ? v.synergiesTriggered : []).slice(0, 12),
      convergence: v.convergence
        ? {
            score: v.convergence.score,
            status: v.convergence.status,
            recommendation: v.convergence.recommendation,
            verificationCoverage: v.convergence.verificationCoverage,
            agreementScore: v.convergence.agreementScore,
            diversityScore: v.convergence.diversityScore,
            certaintyScore: v.convergence.certaintyScore ?? null,
            missionCoverage: v.convergence.missionCoverage,
            unresolvedContradictions: v.convergence.unresolvedContradictions,
            openUncertainties: v.convergence.openUncertainties,
          }
        : null,
      resilience: v.resilience
        ? (() => {
            const validDecisions = (Array.isArray(v.resilience.recoveryDecisions) ? v.resilience.recoveryDecisions : []).filter(
              (dec): dec is NonNullable<typeof dec> => Boolean(dec) && typeof dec === "object",
            );
            return {
              stateEpoch: v.resilience.stateEpoch,
              activeRegime: v.resilience.activeRegime,
              validUnderLatestState: v.resilience.validUnderLatestState,
              recoveryCount: validDecisions.length,
              hedgeDriftSuspended: v.resilience.hedgeDriftSuspended,
              recoveryDecisions: validDecisions.slice(-16).map((dec) => ({
                epoch: clampNonNegInt(dec.epoch, 1),
                action: typeof dec.action === "string" ? dec.action.trim().slice(0, 48) : "",
                blastRadius:
                  typeof dec.blastRadius === "number" && Number.isFinite(dec.blastRadius)
                    ? Math.max(0, dec.blastRadius)
                    : 0,
                rationale: typeof dec.rationale === "string" ? dec.rationale.trim().slice(0, 200) : "",
                timestamp: typeof dec.timestamp === "string" ? dec.timestamp.slice(0, 64) : "",
              })),
            };
          })()
        : null,
      txnMode: v.txnMode ?? null,
      harborSummary: v.harborSummary
        ? {
            stage: v.harborSummary.stage,
            status: v.harborSummary.status,
            passedTests: v.harborSummary.passedTests ?? null,
            executedTests: v.harborSummary.executedTests ?? null,
            baselineTests: v.harborSummary.baselineTests ?? null,
            hostEscapeDetected: Boolean(v.harborSummary.hostEscapeDetected),
            durationMs: v.harborSummary.durationMs ?? 0,
            tamperedPaths,
          }
        : null,
      budgetLedger: v.budgetLedger
        ? {
            totalTokens: v.budgetLedger.totalTokens,
            estimatedCostUsd: v.budgetLedger.estimatedCostUsd,
            maxTotalTokens: v.budgetLedger.maxTotalTokens ?? null,
            maxCostUsd: v.budgetLedger.maxCostUsd ?? null,
            exceeded: Boolean(v.budgetLedger.exceeded),
          }
        : null,
      claimPool: v.claimPool
        ? {
            faultLines: (Array.isArray(v.claimPool.faultLines) ? v.claimPool.faultLines : [])
              .filter((fl): fl is NonNullable<typeof fl> => Boolean(fl) && typeof fl === "object")
              .slice(0, 24)
              .map((fl) => {
                const rawClaim = (fl as { topic?: unknown; claim?: unknown }).topic ?? (fl as { claim?: unknown }).claim;
                return {
                  faultLineId: sanitizeId(fl.faultLineId) ?? "",
                  topic: typeof rawClaim === "string" ? rawClaim.trim().slice(0, 180) : "",
                  opposingArtifactIds: sanitizeIdList(fl.opposingArtifactIds, 12),
                  severity: typeof fl.severity === "string" ? fl.severity.trim().slice(0, 24) : "medium",
                  status: typeof fl.status === "string" ? fl.status.trim().slice(0, 24) : "open",
                  resolutionSummary:
                    typeof fl.resolutionSummary === "string"
                      ? fl.resolutionSummary.trim().slice(0, 180) || null
                      : null,
                };
              }),
            effectiveIndependentFamilies: clampNonNegInt(v.claimPool.effectiveIndependentFamilies),
          }
        : null,
      hypotheses: (Array.isArray(v.hypotheses) ? v.hypotheses : [])
        .filter((h): h is NonNullable<typeof h> => Boolean(h) && typeof h === "object")
        .slice(0, 16)
        .map((h) => {
          const rawStmt = (h as { statement?: unknown; claim?: unknown }).statement ?? (h as { claim?: unknown }).claim;
          return {
            id: sanitizeId(h.id) ?? "",
            statement: typeof rawStmt === "string" ? rawStmt.trim().slice(0, 240) : "",
            status: typeof h.status === "string" ? h.status.trim().slice(0, 24) : "proposed",
            supportingArtifacts: sanitizeIdList(h.supportingArtifacts, 12),
            challengingArtifacts: sanitizeIdList(h.challengingArtifacts, 12),
          };
        }),
      synthesisCoherence: v.synthesisCoherence
        ? {
            passed: Boolean(v.synthesisCoherence.passed),
            fragmentationRiskScore: clampUnit(v.synthesisCoherence.fragmentationRiskScore),
            unsharedEvidenceRecall: clampUnit(v.synthesisCoherence.unsharedEvidenceRecall, 1),
            unresolvedFaultLinesCount: clampNonNegInt(v.synthesisCoherence.unresolvedFaultLinesCount),
            detectedIssues: (Array.isArray(v.synthesisCoherence.detectedIssues)
              ? v.synthesisCoherence.detectedIssues
              : []
            )
              .slice(0, 12)
              .map((issue) => (typeof issue === "string" ? issue.trim().slice(0, 200) : ""))
              .filter(Boolean),
            repaired: Boolean(v.synthesisCoherence.repaired),
          }
        : null,
      outputTokens: clampNonNegInt(v.usage?.outputTokens),
      synthesisPreview: v.synthesis ? v.synthesis.trim().slice(0, 600) : null,
      failure: v.failure ? v.failure.trim().slice(0, 300) : null,
      createdAt: v.createdAt,
      startedAt: v.startedAt ?? null,
      endedAt: v.endedAt ?? null,
    };
  }

  private companionOrchestratorRuns(limit = 20): CompanionOrchestratorRunSummary[] {
    const cap = Math.max(1, Math.min(50, Math.trunc(limit)));
    const recent = this.store.listRecentOrchestratorRuns(cap);
    const running = this.store.listRunningOrchestratorRuns();
    const merged = new Map<string, OrchestratorRunView>();
    for (const rec of running) {
      merged.set(rec.id, this.orchestratorJobs.view(rec));
    }
    for (const rec of recent) {
      if (!merged.has(rec.id)) {
        merged.set(rec.id, this.orchestratorJobs.view(rec));
      }
    }
    const views = [...merged.values()]
      .sort((a, b) => {
        const aLive = a.status === "running" || a.status === "queued" ? 1 : 0;
        const bLive = b.status === "running" || b.status === "queued" ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        return b.createdAt.localeCompare(a.createdAt);
      })
      .slice(0, cap);

    return views.map((v) => this.sanitizeOrchestratorRun(v));
  }

  private async companionProvidersSummary(): Promise<CompanionProvidersSummaryResponse> {
    const view = await this.listProvidersView(false);
    const rawProviders = Array.isArray(view["providers"]) ? (view["providers"] as Array<Record<string, unknown>>) : [];
    const providers: CompanionProviderSummary[] = rawProviders.map((p) => {
      const binary = (p["binary"] as Record<string, unknown> | undefined) ?? {};
      const defaultAuth = (p["defaultAuth"] as Record<string, unknown> | undefined) ?? {};
      const accounts = Array.isArray(p["accounts"]) ? (p["accounts"] as Array<Record<string, unknown>>) : [];
      const authStateRaw = String(defaultAuth["state"] ?? "unknown");
      const validStates = new Set(["authenticated", "unauthenticated", "ready", "missing-key", "unknown"]);
      const authState = (validStates.has(authStateRaw) ? authStateRaw : "unknown") as CompanionProviderSummary["authState"];
      const firstSignedInAccount = accounts.find((a) => {
        if (a["hasLogin"] === true) return true;
        const auth = a["auth"] as Record<string, unknown> | undefined;
        return auth?.["state"] === "authenticated" || auth?.["state"] === "ready";
      });
      const firstAccountAuth = firstSignedInAccount?.["auth"] as Record<string, unknown> | undefined;
      const firstAccountSignedInState: CompanionProviderSummary["authState"] | null =
        firstSignedInAccount?.["hasLogin"] === true || firstAccountAuth?.["state"] === "authenticated"
          ? "authenticated"
          : firstAccountAuth?.["state"] === "ready"
            ? "ready"
            : null;
      const effectiveState: CompanionProviderSummary["authState"] =
        authState === "authenticated" || authState === "ready"
          ? authState
          : firstAccountSignedInState ?? authState;
      const firstAccountEmail =
        (typeof firstAccountAuth?.["email"] === "string" && (firstAccountAuth["email"] as string).trim()
          ? (firstAccountAuth["email"] as string).trim()
          : null) ??
        (typeof firstSignedInAccount?.["email"] === "string" && (firstSignedInAccount["email"] as string).trim()
          ? (firstSignedInAccount["email"] as string).trim()
          : null);
      const accountEmail =
        (typeof defaultAuth["email"] === "string" && defaultAuth["email"].trim() ? defaultAuth["email"].trim() : null) ??
        firstAccountEmail;
      const authSummary =
        (typeof defaultAuth["summary"] === "string" && defaultAuth["summary"].trim() ? defaultAuth["summary"].trim() : null) ??
        (typeof firstAccountAuth?.["summary"] === "string" && (firstAccountAuth["summary"] as string).trim()
          ? (firstAccountAuth["summary"] as string).trim()
          : null) ??
        (firstSignedInAccount?.["hasLogin"] === true && firstAccountEmail ? `Signed in as ${firstAccountEmail}` : null);
      const planTier =
        (typeof defaultAuth["planTier"] === "string" && defaultAuth["planTier"].trim() ? defaultAuth["planTier"].trim() : null) ??
        (typeof firstAccountAuth?.["planTier"] === "string" && (firstAccountAuth["planTier"] as string).trim()
          ? (firstAccountAuth["planTier"] as string).trim()
          : null);
      return {
        id: String(p["id"] ?? ""),
        displayName: String(p["displayName"] ?? p["id"] ?? "Provider"),
        vendorName: String(p["vendorName"] ?? ""),
        subscriptionSummary: typeof p["subscriptionSummary"] === "string" ? p["subscriptionSummary"] : null,
        installed: Boolean(binary["available"]),
        autoProvision: Boolean(p["autoProvision"]),
        supportsInAppLogin: Boolean(p["supportsInAppLogin"]),
        authState: effectiveState,
        authSummary,
        accountEmail,
        planTier,
        accountCount: accounts.length,
      };
    });

    const assistant = this.assistantFor(false);
    const modelPref = assistant?.store.getProfile().model;
    let activeDefault: CompanionProvidersSummaryResponse["activeDefault"] = null;
    if (modelPref?.providerId) {
      const account = modelPref.accountId ? this.store.getProviderAccount(modelPref.accountId) : null;
      activeDefault = {
        providerId: modelPref.providerId,
        accountLabel: account?.name ?? null,
        modelId: modelPref.modelId ?? null,
      };
    }

    return {
      version: ANCILLA_VERSION,
      providers,
      activeDefault,
    };
  }

  private clusterSnapshotToFleet(clusterSnap: {
    localHost: {
      hostname: string;
      gpus: {
        index: number;
        name: string;
        memoryUsedMiB: number;
        memoryTotalMiB: number;
        utilizationPct?: number;
        temperatureC?: number;
        powerDrawW?: number;
      }[];
      residentInstances?: MeshResidentInstance[];
      queueDepth?: number;
      sampledAt: number;
      telemetryAgeMs: number;
    };
    peerHosts?: Array<{
      hostId: string;
      hostname: string;
      residentInstances?: MeshResidentInstance[];
      queueDepth?: number;
    }>;
    fleetSnapshot: FleetSnapshot | null;
  }): FleetSnapshot {
    if (clusterSnap.fleetSnapshot) {
      const base = clusterSnap.fleetSnapshot;
      const peerByHost = new Map(
        (clusterSnap.peerHosts ?? []).map((p) => [p.hostId.toLowerCase(), p]),
      );
      return {
        ...base,
        machines: base.machines.map((m) => {
          if (m.isSelf) {
            return {
              ...m,
              ...(clusterSnap.localHost.residentInstances
                ? { residentInstances: clusterSnap.localHost.residentInstances }
                : {}),
              ...(clusterSnap.localHost.queueDepth !== undefined
                ? { queueDepth: clusterSnap.localHost.queueDepth }
                : {}),
            };
          }
          const matched = peerByHost.get(m.hostname.toLowerCase()) ?? peerByHost.get(m.id.toLowerCase());
          if (!matched) return m;
          return {
            ...m,
            ...(matched.residentInstances ? { residentInstances: matched.residentInstances } : {}),
            ...(matched.queueDepth !== undefined ? { queueDepth: matched.queueDepth } : {}),
          };
        }),
      };
    }
    const now = Date.now();
    return {
      ok: true,
      tailscaleConnected: false,
      localHardware: {
        hostname: clusterSnap.localHost.hostname,
        platform: process.platform,
        arch: process.arch,
        cpuCount: 1,
        totalMemoryMiB: 0,
        freeMemoryMiB: 0,
        gpus: clusterSnap.localHost.gpus.map((g) => ({
          index: g.index,
          name: g.name,
          memoryUsedMiB: g.memoryUsedMiB,
          memoryTotalMiB: g.memoryTotalMiB,
          utilizationPct: g.utilizationPct ?? 0,
          temperatureC: g.temperatureC ?? 0,
          ...(g.powerDrawW !== undefined ? { powerDrawW: g.powerDrawW } : {}),
        })),
        sampledAt: clusterSnap.localHost.sampledAt,
        telemetryAgeMs: clusterSnap.localHost.telemetryAgeMs,
      },
      machines: [],
      updatedAt: now,
      sampledAt: clusterSnap.localHost.sampledAt,
      telemetryAgeMs: clusterSnap.localHost.telemetryAgeMs,
    };
  }

  private async companionFleet(force = false): Promise<FleetSnapshot> {
    const now = Date.now();
    if (!force && this.fleetCache && now - this.fleetCache.at < 15_000) {
      return this.fleetCache.value;
    }
    if (!force && this.fleetPoller && !this.fleetPoller.isStopped()) {
      const latest = this.fleetPoller.getLatestSnapshot();
      if (latest?.fleetSnapshot && now - latest.sampledAt < 30_000) {
        if (now - latest.sampledAt >= 15_000 && !this.inflightFleet) {
          void this.fleetPoller.pollNow({ forceRefresh: false }).catch(() => undefined);
        }
        this.fleetCache = { at: latest.sampledAt, value: latest.fleetSnapshot };
        return latest.fleetSnapshot;
      }
    }
    if (this.inflightFleet) {
      return this.inflightFleet;
    }
    if (this.fleetPoller && !this.fleetPoller.isStopped()) {
      const task = this.fleetPoller
        .pollNow(force ? { forceRefresh: true, allowHalfOpenRecovery: true } : { forceRefresh: false })
        .then((clusterSnap) => {
          const snap = this.clusterSnapshotToFleet(clusterSnap);
          this.fleetCache = { at: Date.now(), value: snap };
          return snap;
        })
        .finally(() => {
          this.inflightFleet = null;
        });
      this.inflightFleet = task;
      return task;
    }
    const listenAddr = this.server.address();
    const localPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : this.options.port;
    const tunnel = this.companionTunnel.snapshot();
    const { backendApiKeys } = readMeshBackendConfig(this.options.dataDir);
    const fleetExec = this.hasCustomExec ? this.toFleetExec() : undefined;
    const isolateInMemoryServers = this.hasCustomExec && this.options.dataDir === ":memory:";
    const task = Promise.resolve(this.localRuntime ? this.localRuntime.asFleetModelServer() : null)
      .then((localRuntimeServer) => {
        const localResidency = this.getLocalResidencySnapshot();
        return discoverTailnetFleet({
          localPort,
          ...(tunnel.remoteUrl ? { currentRemoteUrl: tunnel.remoteUrl } : {}),
          ...(fleetExec ? { exec: fleetExec } : {}),
          ...(isolateInMemoryServers
            ? {
                preloadedServers:
                  localRuntimeServer?.reachable && localRuntimeServer.models.length > 0 ? [localRuntimeServer] : [],
              }
            : {}),
          backendApiKeys,
          localRuntimeServer,
          ...(localResidency.residentInstances ? { localResidentInstances: localResidency.residentInstances } : {}),
          ...(localResidency.queueDepth !== undefined ? { localQueueDepth: localResidency.queueDepth } : {}),
          remoteTimeoutMs: 1_800,
          skipFallbackOnMeshTimeout: true,
        });
      })
      .then((snapshot) => {
        this.fleetCache = { at: Date.now(), value: snapshot };
        return snapshot;
      })
      .finally(() => {
        this.inflightFleet = null;
      });
    this.inflightFleet = task;
    return task;
  }

  private toFleetExec(): FleetExecFn {
    return async (file, args, options) => {
      const res = await this.options.exec(file, args, { timeoutMs: options.timeout });
      if (res.exitCode !== 0) {
        throw new Error(res.stderr?.trim() || `${file} exited with code ${res.exitCode}`);
      }
      return { stdout: res.stdout, stderr: res.stderr ?? "" };
    };
  }

  private localListeningPort(): number {
    const addr = this.server.address();
    return typeof addr === "object" && addr ? addr.port : this.options.port;
  }

  private isOwnLocalMeshUrl(rawUrl: string | null | undefined): boolean {
    if (!rawUrl) return false;
    try {
      const parsed = new URL(rawUrl);
      const localPort = this.localListeningPort();
      if (parsed.protocol !== "http:" || localPort <= 0) return false;
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      if (!isLoopbackBind(host)) return false;
      const port = parsed.port ? Number(parsed.port) : 80;
      return port === localPort && parsed.pathname.replace(/\/+$/, "") === "/api/mesh/v1";
    } catch {
      return false;
    }
  }

  private resolveAccountApiKey(account: ProviderAccountRecord | null): string | null {
    const resolved = this.profilesFor().resolveApiKey(account);
    if (resolved !== null) return resolved;
    if (account?.providerId === "api" && this.options.token && this.isOwnLocalMeshUrl(account.apiBaseUrl)) {
      return this.options.token;
    }
    return null;
  }

  private async syncTailnetMeshProviders(
    precomputedFleet?: FleetSnapshot,
  ): Promise<{ fleet: FleetSnapshot; syncedAccounts: string[] }> {
    if (!precomputedFleet && this.inflightMeshSync) {
      return this.inflightMeshSync;
    }
    const task = (async () => {
      const fleet = precomputedFleet ?? (await this.companionFleet(true));
      if (this.options.cloudMode) {
        return { fleet, syncedAccounts: [] };
      }
      const syncedAccounts: string[] = [];
      let changed = false;

      let migratedSessions = false;
      const allApiAccounts = this.store.listProviderAccounts("api");

      for (const machine of fleet.machines) {
        if (!machine.online) continue;
        let id: string;
        let apiBaseUrl: string;
        let defaultModelId: string | null;
        let customModels: string[];
        let remoteMeshSlug: string | null = null;
        let remoteMeshHostMatches: string[] = [];

        if (machine.isSelf) {
          const localCatalog = buildMeshModelCatalog(machine.modelServers);
          const localPort = this.localListeningPort();
          if (localCatalog.models.length === 0 || localPort <= 0) continue;
          id = "api-mesh-local";
          apiBaseUrl = `http://127.0.0.1:${localPort}/api/mesh/v1`;
          defaultModelId = localCatalog.models[0] ?? null;
          customModels = localCatalog.models.slice(1);
        } else {
          const candidate =
            machine.modelServers.find((srv) => srv.kind === "ancilla-mesh" && srv.reachable && srv.models.length > 0) ??
            machine.modelServers.find((srv) => srv.reachable && !srv.requiresAuth && srv.models.length > 0);
          if (!candidate) continue;

          const slug =
            machine.hostname
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "")
              .slice(0, 40) || machine.id.slice(0, 12);
          id = `api-mesh-${slug}`;
          apiBaseUrl = candidate.baseUrl.replace(/\/+$/, "");
          defaultModelId = candidate.activeModel ?? candidate.models[0] ?? null;
          customModels = candidate.models.filter((model) => model !== defaultModelId);
          if (candidate.kind === "ancilla-mesh") {
            remoteMeshSlug = slug;
            remoteMeshHostMatches = [machine.dnsName?.toLowerCase(), machine.tailscaleIp?.toLowerCase()].filter(
              (v): v is string => Boolean(v),
            );
          }
        }

        const gpus = machine.hardware?.gpus ?? [];
        let label = machine.hostname;
        if (gpus.length > 0) {
          const firstGpu = gpus[0]!.name.replace(/^NVIDIA GeForce /i, "");
          label = gpus.length > 1 ? `${machine.hostname} (${gpus.length}× ${firstGpu})` : `${machine.hostname} (${firstGpu})`;
        }

        const existing = this.store.getProviderAccount(id);
        const sameModels =
          existing !== null &&
          existing.customModels.length === customModels.length &&
          existing.customModels.every((m, idx) => m === customModels[idx]);
        const upToDate =
          existing !== null &&
          existing.providerId === "api" &&
          existing.name === label &&
          existing.apiKind === "openai" &&
          existing.apiBaseUrl === apiBaseUrl &&
          existing.defaultModelId === defaultModelId &&
          sameModels;

        if (!upToDate) {
          this.store.upsertProviderAccount({
            id,
            providerId: "api",
            name: label,
            apiKind: "openai",
            apiBaseUrl,
            defaultModelId,
            customModels,
          });
          if (existing) {
            await this.closeProviderAccountHosts("api", id, "Tailnet machine models updated.").catch(() => undefined);
          }
          changed = true;
        }

        // Self-heal stale keyless direct-Unsloth (:8888) accounts pointing at this peer by migrating to the authenticated mesh account.
        if (remoteMeshSlug) {
          for (const acct of allApiAccounts) {
            if (acct.id === id || acct.secretKeyId) continue;
            const rawBase = acct.apiBaseUrl?.toLowerCase() ?? "";
            const isLegacySlug = acct.id === `api-tailnet-${remoteMeshSlug}-unsloth`;
            const isPeerUnslothUrl = remoteMeshHostMatches.some((h) => rawBase.includes(`${h}:8888`));
            if (!isLegacySlug && !isPeerUnslothUrl) continue;

            const moved = this.store.migrateProviderAccountReferences(acct.id, id, "api");
            if (moved > 0) migratedSessions = true;
            await this.closeProviderAccountHosts("api", acct.id, "Migrated to Ancilla Mesh.").catch(() => undefined);
            this.store.deleteProviderAccount(acct.id);
            changed = true;
          }
        }
        syncedAccounts.push(id);
      }

      if (migratedSessions) {
        this.notifySessionsChange();
      }
      if (changed) {
        this.orchestratorCatalogCache = null;
        this.emit("ancilla", { type: "providers-changed" });
      }
      return { fleet, syncedAccounts };
    })();

    if (!precomputedFleet) {
      this.inflightMeshSync = task.finally(() => {
        this.inflightMeshSync = null;
      });
      return this.inflightMeshSync;
    }
    return task;
  }

  private async controlCompanionTunnel(opts: {
    action: "start" | "stop";
    mode?: TunnelMode;
    remoteUrl?: string;
    tailscalePort?: number;
  }): Promise<CompanionConnectivityView> {
    if (opts.action === "stop") {
      await this.companionTunnel.stop();
      return this.companionConnectivity();
    }
    const listenAddr = this.server.address();
    const localPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : this.options.port;
    const mode = opts.mode ?? (opts.remoteUrl ? "external" : "cloudflared");
    if (this.options.cloudMode && mode === "cloudflared") {
      throw new HttpError(
        403,
        "Unauthenticated trycloudflare quick tunnels are disabled in cloud mode; use Tailscale or an authenticated external HTTPS reverse proxy.",
      );
    }
    await this.companionTunnel.start({
      mode,
      localPort,
      ...(opts.remoteUrl ? { remoteUrl: opts.remoteUrl } : {}),
      ...(opts.tailscalePort !== undefined ? { tailscalePort: opts.tailscalePort } : {}),
    });
    return this.companionConnectivity();
  }

  /** What is left of the boot budget, on the lock's clock. */
  private bootRemaining(): number {
    return Math.max(0, this.bootStartedAt + this.bootBudgetMs - this.ownerDeps.now());
  }

  /**
   * A wait of the sweeps at boot: at most what is left of the budget, and once that is spent the budget's signal
   * fires, so the sweep that asked stops at once and the other one never starts waiting.
   */
  private async bootWait(ms: number, signal?: AbortSignal): Promise<boolean> {
    const slept = await this.ownerDeps.wait(Math.min(ms, this.bootRemaining()), signal);
    if (this.bootRemaining() <= 0) {
      this.bootBudget.abort();
    }
    return slept && !this.bootBudget.signal.aborted;
  }

  /**
   * Binds the port. An address in use is an error to report, as today, except when the folder's lock was contended at
   * the claim: the previous owner may hold the port for the tail of its close (the desktop shell passes the same port
   * it saved), so the bind is tried again every `OWNER_POLL_MS` until the boot budget is spent.
   */
  private async bind(): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await new Promise<void>((resolve, reject) => {
          // A port that is taken is an error to report, not an uncaught event that ends the process after the fact.
          const refused = (error: Error) => reject(error);
          this.server.once("error", refused);
          this.server.listen(this.options.port, this.options.host, () => {
            this.server.off("error", refused);
            resolve();
          });
        });
        return;
      } catch (error) {
        const remaining = this.bootRemaining();
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || !this.ownerLock.wasContended || this.closed || remaining <= 0) {
          throw error;
        }
        if (attempt === 0) {
          this.ownerDeps.log(`port ${this.options.port} is still in use, most likely by the Ancilla that owned ${this.options.dataDir} until now: trying again until it is free.`);
        }
        if (!(await this.ownerDeps.wait(Math.min(OWNER_POLL_MS, remaining), this.shutdownSignal.signal))) {
          throw error;
        }
      }
    }
  }

  /**
   * The turns the last process left running become of unknown fate; a database another process has locked is waited
   * for. A close ends it at once, in the middle of a wait too: nothing here touches the store after that. The boot
   * budget ends it the same way.
   */
  private async sweepTurnsAtBoot(signal: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.closed || signal.aborted) {
        return;
      }
      try {
        const unknown = this.store.markRunningTurnsUnknown();
        if (unknown > 0) {
          this.log(`${unknown} turn(s) the last process left running are now of unknown outcome.`);
        }
        return;
      } catch (error) {
        const delay = this.options.bootSweepRetryMs[attempt];
        if (!isStoreBusy(error) || delay === undefined || this.closed) {
          this.log(`the turn sweep at boot failed: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (!(await this.bootWait(delay, signal))) {
          return;
        }
      }
    }
  }

  /** Stops accepting requests and ends the connections open; a server that never listened has nothing to close. */
  private async closeListener(): Promise<void> {
    await this.tlsStarting?.catch(() => undefined);
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve())),
    );
    if (this.tlsServer) {
      const tls = this.tlsServer;
      this.tlsServer = null;
      this.tlsBoundPort = null;
      tls.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        tls.close((error) => (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve())),
      );
    }
  }

  /**
   * Closes everything, in the order the data needs: the Orchestrator's and the research runs first, then the hosts and
   * the rest at once, the listener, the store, and the folder's lock last. With `freePortFirst` the listener goes right
   * away instead, before the hosts are waited for: the desktop shell's next launch then finds the port free while this
   * one winds down (it waits on the lock, whose record says the close has begun). Requests get no 503 in that mode,
   * which is why the command line's signals keep the default.
   */
  async close(options: { freePortFirst?: boolean } = {}): Promise<void> {
    this.closed = true;
    // First of all: a launcher waiting on this folder reads the record, and keeps waiting instead of refusing.
    this.ownerLock.markClosing();
    this.shutdownSignal.abort();
    // Before the agents' turns, the listener and the hosts go: what fails because of that would look like how a run went.
    void this.orchestratorJobs?.beginClose();
    if (options.freePortFirst) {
      // Interrupt in-process API agent turns BEFORE tearing down loopback listener sockets
      // so turns calling /api/mesh/v1/* settle cleanly as 'cancelled' rather than racing socket drops.
      await Promise.all(
        [...this.hosts.values()]
          .filter((managed) => managed.handle instanceof ApiAgentHost)
          .map((managed) => (managed.handle as ApiAgentHost).interruptActiveTurns("Server shutting down.")),
      );
      await this.closeListener();
    }
    this.wakeStartWaiters();
    this.subscriptionReader.close();
    await this.linuxInstaller.close();
    await this.providerCliInstaller.close();
    for (const attempt of this.loginAttempts.values()) {
      attempt.abortPrepare?.abort();
    }
    for (const child of this.loginChildren.values()) child.kill();
    this.loginChildren.clear();
    if (this.changeTimer !== null) {
      clearTimeout(this.changeTimer);
      this.changeTimer = null;
    }
    if (this.settleTimer !== null) {
      clearInterval(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.meshSyncTimer !== null) {
      clearTimeout(this.meshSyncTimer);
      this.meshSyncTimer = null;
    }
    this.fleetPoller?.stop();
    this.placementCoordinator?.close();
    this.titleQueue.length = 0;
    // Research jobs go first: their workers still need the hosts to take the interrupts. A server refused by the
    // folder's lock never opened them, nor the store.
    await this.researchJobs?.close();
    await this.orchestratorJobs?.close();
    this.machineStopUnsub?.();
    this.machineStopUnsub = null;
    this.sse.close();
    this.mdnsAdvertiser?.close();
    this.mdnsAdvertiser = null;
    this.companionDevices.clearEphemeral();
    await this.companionTunnel.stop().catch(() => undefined);
    // What is left waits on something that may never answer, so all of it waits at once and the longest wait bounds the
    // close (`worstCaseCloseMs` adds it up): the starts still open, each registered host, the title worker, and the `!`
    // commands still running. The listener stays up meanwhile, so a request is answered 503 instead of being refused.
    const registered = [...this.hosts.values()];
    await Promise.all([
      this.settleStarts(),
      ...registered.map((managed) => this.closeHost(managed)),
      this.titleWorker ? settledWithin(this.titleWorker, this.hostWaits.startsMs) : undefined,
      stopPendingCaptures(this.pendingCaptures, { graceMs: this.hostWaits.shellsMs }),
      this.launchManager ? this.launchManager.stopAll({ graceMs: this.hostWaits.shellsMs }) : undefined,
    ]);
    this.launchManager = null;
    if (this.machineControl) {
      await this.machineControl.dispose().catch(() => undefined);
      this.machineControl = null;
    }
    this.terminalSessions.closeAll();
    this.authorizationHub?.clear();
    this.authorizationHub = null;
    this.hosts.clear();
    if (!options.freePortFirst) {
      await this.closeListener();
    }
    // Last, and flagged first: a frame from a host that outlived its close finds the store closed and is dropped.
    this.storeClosed = true;
    this.browserSockets?.close();
    this.browserSockets = null;
    this.browserWatchers?.close();
    this.browserWatchers = null;
    this.browseRunner?.stop();
    this.browseRunner = null;
    this.browseSites = null;
    this.connectorRunner?.stop();
    this.connectorRunner = null;
    this.connectorState?.registry.close();
    this.connectorState = null;
    this.cloudSyncManager?.close();
    this.cloudSyncManager = null;
    this.sentinelHost?.close();
    this.sentinelHost = null;
    await this.browserService?.dispose().catch(() => undefined);
    this.browserService = null;
    // The voice first: a call reads and writes the assistant's database, and it hangs up before that closes.
    this.voiceSockets?.close();
    await this.voiceService?.close().catch(() => undefined);
    this.voiceService = null;
    this.voiceSockets = null;
    // Stop managed local inference servers only after hosts, listener, and voice calls have finished closing,
    // so active turns are cleanly interrupted instead of receiving mid-stream "server is shutting down" errors.
    await this.localRuntime?.close().catch(() => undefined);
    this.assistant?.close();
    this.assistant = null;
    this.store?.close();
    await Promise.all([...this.temporaryGeneralWorkspaces].map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
    this.temporaryGeneralWorkspaces.clear();
    // After the store: the folder is another server's only once nothing here can write to it.
    this.ownerLock.release();
  }

  /**
   * Waits up to `hostWaits.startsMs` for every host start in flight, then gives up on those still open: each is marked
   * abandoned, forgotten, and its host closed (which ends a start that is still waiting for an answer). An abandoned
   * start that answers later is closed and never registered, so it cannot outlive the restart or shutdown that gave
   * up on it. During a shutdown a start that answers inside the wait finds the server closed, so it too is closed in
   * the background and never awaited: `close()` does not wait for those closes (a host that ignores both the end of
   * its input and SIGTERM can outlive a server that exits; see docs/muse-recovery.md).
   */
  private async settleStarts(): Promise<void> {
    const open = [...this.starting.values()];
    if (open.length > 0) {
      await settledWithin(Promise.allSettled(open), this.hostWaits.startsMs);
    }
    for (const [key, token] of this.startTokens) {
      token.abandoned = true;
      if (token.handle && !token.closing) {
        token.closing = true;
        closeInBackground(token.handle);
      }
      this.starting.delete(key);
    }
    this.startTokens.clear();
  }

  /** Closes one registered host, for at most `hostWaits.closeMs`; a host that will not close is dropped all the same. */
  private async closeHost(managed: ManagedHost): Promise<void> {
    const closing = (async () => managed.handle.close())();
    closing.catch(() => undefined);
    await settledWithin(closing, this.hostWaits.closeMs);
  }

  /**
   * One event to every client of the stream, serialised once and shared. Nothing here merges or drops an event for a
   * client that keeps up, `session-status` and the lifecycle edges above all; what the stream sheds is a client that
   * does not (see `SseBroadcaster`), and a research run's own sessions, which no client has any use for.
   */
  private emit(eventType: string, eventPayload: unknown): void {
    if (this.closed || this.storeClosed) {
      return;
    }
    if (this.isResearchFrame(eventType, eventPayload)) {
      this.sse.countSkipped();
      return;
    }
    let serializedMessage: string;
    let serializedDeviceMessage: string | undefined;
    let eventId: number | undefined;
    try {
      const jsonBody = JSON.stringify(eventPayload);
      if (typeof jsonBody !== "string") {
        throw new TypeError("the event has no JSON form");
      }
      eventId = (this.nextSseEventId += 1);
      serializedMessage = `id: ${eventId}\nevent: ${eventType}\ndata: ${jsonBody}\n\n`;
      if (eventType === "ancilla" && typeof eventPayload === "object" && eventPayload !== null) {
        const candidate = eventPayload as { type?: unknown; sessionId?: unknown; run?: unknown };
        if (candidate.type === "orchestrator-run" && candidate.run && typeof candidate.run === "object") {
          const sanitized = this.sanitizeOrchestratorRun(candidate.run as OrchestratorRunView);
          const deviceBody = JSON.stringify({
            type: "orchestrator-run",
            sessionId: candidate.sessionId,
            run: sanitized,
          });
          serializedDeviceMessage = `id: ${eventId}\nevent: ${eventType}\ndata: ${deviceBody}\n\n`;
        } else if (candidate.type === "local-runtime-changed") {
          const rawObj = candidate as Record<string, unknown>;
          const sanitizedStatus =
            rawObj["status"] !== undefined ? sanitizeLocalRuntimeStatusForDevice(rawObj["status"]) : undefined;
          const deviceBody = JSON.stringify({
            type: "local-runtime-changed",
            ...(sanitizedStatus ? { status: sanitizedStatus } : {}),
            ...(typeof rawObj["fleetInvalidated"] === "boolean"
              ? { fleetInvalidated: rawObj["fleetInvalidated"] }
              : {}),
          });
          serializedDeviceMessage = `id: ${eventId}\nevent: ${eventType}\ndata: ${deviceBody}\n\n`;
        }
      }
    } catch (serializationErr) {
      this.sse.countSerializationFailure();
      const errDetail = serializationErr instanceof Error ? serializationErr.message : String(serializationErr);
      this.log(`event stream: could not serialise a ${eventType} event: ${errDetail}`);
      return;
    }
    const frameBytes =
      Buffer.byteLength(serializedMessage) +
      (serializedDeviceMessage !== undefined ? Buffer.byteLength(serializedDeviceMessage) : 0);
    if (frameBytes <= 512 * 1024) {
      this.sseReplayMeta.push({ id: eventId, bytes: frameBytes });
      this.sseReplayBytes += frameBytes;
      while (this.sseReplayMeta.length > 256 || (this.sseReplayMeta.length > 1 && this.sseReplayBytes > 512 * 1024)) {
        const old = this.sseReplayMeta.shift()!;
        this.sseReplayBytes -= old.bytes;
      }
    }
    this.sse.publish(serializedMessage, eventId, serializedDeviceMessage);
  }

  private isResearchFrame(eventType: string, eventPayload: unknown): boolean {
    if (eventType !== "ancilla" || typeof eventPayload !== "object" || eventPayload === null) {
      return false;
    }
    const candidate = eventPayload as { type?: unknown; sessionId?: unknown };
    if ((candidate.type !== "msp" && candidate.type !== "session-status") || typeof candidate.sessionId !== "string") {
      return false;
    }
    return this.knownResearchSession(candidate.sessionId);
  }

  private knownResearchSession(targetSessionId: string): boolean {
    const cachedOrigin = this.researchOrigins.get(targetSessionId);
    if (cachedOrigin !== undefined) {
      return cachedOrigin;
    }
    const nextLookupTime = this.researchMisses.get(targetSessionId);
    if (nextLookupTime !== undefined) {
      if (performance.now() < nextLookupTime) {
        return false;
      }
      this.researchMisses.delete(targetSessionId);
    }
    let isResearchWorker = false;
    try {
      const sessionRow = this.store.getSession(targetSessionId);
      if (sessionRow === null) {
        this.rememberResearchMiss(targetSessionId);
        return false;
      }
      isResearchWorker = sessionRow.origin === "research-worker" || sessionRow.origin === "orchestrator-worker";
    } catch {
      return false;
    }
    this.rememberResearchOrigin(targetSessionId, isResearchWorker);
    return isResearchWorker;
  }

  private rememberResearchMiss(missingSessionId: string): void {
    this.researchMisses.delete(missingSessionId);
    if (this.researchMisses.size >= RESEARCH_ORIGIN_CACHE_LIMIT) {
      const oldestEntry = this.researchMisses.keys().next();
      if (!oldestEntry.done) {
        this.researchMisses.delete(oldestEntry.value);
      }
    }
    this.researchMisses.set(missingSessionId, performance.now() + RESEARCH_MISS_MS);
  }

  private rememberResearchOrigin(targetSessionId: string, isResearch: boolean): void {
    if (this.researchOrigins.size >= RESEARCH_ORIGIN_CACHE_LIMIT) {
      const firstEntry = this.researchOrigins.keys().next();
      if (!firstEntry.done) {
        this.researchOrigins.delete(firstEntry.value);
      }
    }
    this.researchOrigins.set(targetSessionId, isResearch);
  }

  private notifySessionsChange(): void {
    if (Boolean(this.changeTimer) || this.closed) {
      return;
    }
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.emit("ancilla", { type: "sessions-changed" as const });
    }, 120);
  }

  private sessionsChanged(): void {
    this.notifySessionsChange();
  }

  private static readonly AUTH_COOKIE = "ancilla_token";
  private static readonly AUTH_SESSION_COOKIE = "ancilla_session";

  private issueSessionCookie(maxAgeSec = 604800): string {
    const sid = randomBytes(12).toString("hex");
    const exp = Math.floor(Date.now() / 1000) + maxAgeSec;
    const payload = `v1.${sid}.${exp}.${this.sessionCookieEpoch}`;
    const sig = createHmac("sha256", this.sessionCookieSecret)
      .update(`${payload}:${this.options.token ?? ""}`)
      .digest("base64url");
    return `${payload}.${sig}`;
  }

  private verifySessionCookie(raw: string | null): boolean {
    if (!raw || !this.options.token) return false;
    const parts = raw.split(".");
    if (parts.length !== 5 || parts[0] !== "v1") return false;
    const [, sid, expRaw, epochRaw, sig] = parts;
    if (!sid || !expRaw || !epochRaw || !sig) return false;
    const exp = Number(expRaw);
    const epoch = Number(epochRaw);
    if (!Number.isFinite(exp) || !Number.isFinite(epoch)) return false;
    if (epoch !== this.sessionCookieEpoch) return false;
    if (exp < Math.floor(Date.now() / 1000)) return false;
    const payload = `v1.${sid}.${expRaw}.${epochRaw}`;
    const expectedSig = createHmac("sha256", this.sessionCookieSecret)
      .update(`${payload}:${this.options.token}`)
      .digest("base64url");
    return safeEqual(sig, expectedSig);
  }

  private foreignOrigin(incomingReq: IncomingMessage): string | null {
    const rawOrigin = incomingReq.headers["origin"];
    if (typeof rawOrigin !== "string" || rawOrigin.length === 0) {
      return (null);
    }
    const hostHeader = typeof incomingReq.headers["host"] === "string" ? incomingReq.headers["host"].trim().toLowerCase() : "";
    if (hostHeader.length > 0) {
      const lowerOrigin = rawOrigin.trim().toLowerCase();
      const forwardedProto = headerText(incomingReq, "x-forwarded-proto")?.toLowerCase().split(",")[0]?.trim();
      const httpsOnlyProxy = forwardedProto === "https";
      try {
        const parsedOrigin = new URL(lowerOrigin);
        const isHttps = parsedOrigin.protocol === "https:";
        const isHttp = parsedOrigin.protocol === "http:";
        if ((isHttps || (isHttp && !httpsOnlyProxy)) && !parsedOrigin.username && !parsedOrigin.password) {
          const defaultPort = isHttps ? "443" : "80";
          const isCanonicalOrigin =
            lowerOrigin === parsedOrigin.origin ||
            (parsedOrigin.port === "" && lowerOrigin === `${parsedOrigin.protocol}//${parsedOrigin.hostname}:${defaultPort}`);
          const hostMatches =
            hostHeader === parsedOrigin.host ||
            (parsedOrigin.port === "" && hostHeader === `${parsedOrigin.hostname}:${defaultPort}`);
          if (isCanonicalOrigin && hostMatches) {
            return (null);
          }
        }
      } catch {
        /* malformed Origin stays treated as foreign */
      }
    }
    return rawOrigin;
  }

  private cookie(incomingReq: IncomingMessage, cookieName: string): string | null {
    const headerValue = incomingReq.headers["cookie"];
    if (typeof headerValue !== "string") {
      return (null);
    }
    const cookieTokens = headerValue.split(";");
    for (const segment of cookieTokens) {
      const parts = segment.trim().split("=");
      const key = parts[0];
      const val = parts.slice(1).join("=");
      if (key === cookieName) {
        return safeDecode(val);
      }
    }
    return (null);
  }

  private cors(incomingReq: IncomingMessage, outgoingRes: ServerResponse): boolean {
    const requestOrigin = this.foreignOrigin(incomingReq);
    if (!requestOrigin) {
      return (true);
    }
    if (!this.options.allowOrigins.includes(requestOrigin)) {
      return (false);
    }
    outgoingRes.setHeader("access-control-allow-origin", requestOrigin);
    outgoingRes.setHeader("vary", "Origin");
    outgoingRes.setHeader("access-control-allow-credentials", "true");
    outgoingRes.setHeader("access-control-allow-headers", "authorization, content-type, range, last-event-id");
    outgoingRes.setHeader("access-control-allow-methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
    return (true);
  }

  private clearActiveMeshHostModelCaches(): void {
    for (const h of this.hosts.values()) {
      if (
        h.providerId === "api" &&
        (h.accountId === "api-mesh-local" || h.accountId?.startsWith("api-mesh-")) &&
        h.handle instanceof ApiAgentHost
      ) {
        h.handle.clearModelCache();
      }
    }
  }

  private getLocalResidencySnapshot(): { residentInstances?: MeshResidentInstance[]; queueDepth?: number } {
    if (!this.localRuntime) return {};
    const instances =
      typeof this.localRuntime.listInstances === "function" ? this.localRuntime.listInstances() : [];
    const residentInstances: MeshResidentInstance[] = instances.map((inst) => ({
      modelId: inst.modelId,
      canonicalId: inst.canonicalId ?? null,
      aliases: [...(inst.aliases ?? [])],
      gpuIds: [...inst.gpuIds],
      requestedContextLength: inst.requestedContextLength ?? inst.contextLength,
      effectiveContextLength: inst.effectiveContextLength ?? inst.contextLength,
      parallelSlots: inst.parallelSlots,
      estimatedVramMiB: inst.estimatedVramMiB,
      activeRequests: inst.activeRequests,
      status: inst.status,
      backend: "ancilla-local",
    }));
    const rawQueueDepth = (this.localRuntime as { queueDepth?: unknown }).queueDepth;
    const queueDepth = typeof rawQueueDepth === "number" && Number.isFinite(rawQueueDepth) ? Math.max(0, Math.trunc(rawQueueDepth)) : undefined;
    return {
      residentInstances,
      ...(queueDepth !== undefined ? { queueDepth } : {}),
    };
  }

  private notifyLocalRuntimeChanged(opts: { fleetInvalidated?: boolean; skipBroadcast?: boolean } = {}): void {
    this.meshCache.invalidate();
    this.fleetCache = null;
    this.orchestratorCatalogCache = null;
    this.clearActiveMeshHostModelCaches();
    if (opts.skipBroadcast || this.closed) return;
    const emitEvent = (status?: unknown) => {
      if (this.closed) return;
      this.emit("ancilla", {
        type: "local-runtime-changed",
        ...(status !== undefined && status !== null ? { status } : {}),
        fleetInvalidated: opts.fleetInvalidated !== false,
      });
    };
    if (this.localRuntime && typeof this.localRuntime.status === "function") {
      const timeout = new Promise<null>((resolve) => {
        const t = setTimeout(() => resolve(null), 150);
        t.unref?.();
      });
      void Promise.race([this.localRuntime.status({ refresh: false }).catch(() => null), timeout]).then((status) => {
        emitEvent(status ?? undefined);
      });
    } else {
      emitEvent();
    }
  }

  /** A local model began to answer, or is done. No model came or went, so nothing that is cached is dropped, here or by a client. */
  private notifyLocalAnsweringChanged(): void {
    void this.localRuntime?.knownStatus().then(
      (status) => this.emit("ancilla", { type: "local-runtime-changed", status, fleetInvalidated: false }),
      () => undefined,
    );
  }

  private async isVerifiedTailnetServeHost(req: IncomingMessage, routePath: string): Promise<boolean> {
    if (this.options.cloudMode) return false;
    const meshRoute = isMeshPath(routePath);
    if (!meshRoute && isCompanionPath(routePath)) {
      // Keep enforceHost strict on /api/companion/* (including /api/companion/pair/complete).
      return false;
    }
    const host = normalizeHost(req.headers["host"]);
    if (!host) return false;
    const snap = await this.tailscaleIdentity.snapshot(false).catch(() => null);
    const selfDns = snap?.selfDnsName?.trim().toLowerCase() ?? "";
    const hostIsSelfOrTrusted =
      this.isRequestHostTrusted(req, false) ||
      isLoopbackBind(host) ||
      (selfDns.length > 0 && host === selfDns) ||
      Boolean(snap?.allowedIps.has(host));
    if (!hostIsSelfOrTrusted) {
      return false;
    }
    if (!meshRoute && (!selfDns || host !== selfDns)) {
      return false;
    }
    const verified = await this.tailscaleIdentity.verifyRequest(req).catch(() => ({ ok: false }));
    return verified.ok;
  }

  private isRequestHostTrusted(incomingReq: IncomingMessage, isCompanionTls: boolean): boolean {
    const header = incomingReq.headers["host"];
    if (trustedHost(header, this.trustedHosts) || trustedHost(header, this.dynamicTrustedHosts)) {
      return true;
    }
    if (!isCompanionTls) return false;
    const host = normalizeHost(header);
    if (!host) return false;
    const localNames = new Set<string>([
      "localhost",
      "127.0.0.1",
      "::1",
      "ancilla.local",
      osHostname().trim().toLowerCase(),
      ...discoverLanIpv4(),
    ]);
    return localNames.has(host);
  }

  private authenticateBearer(incomingReq: IncomingMessage): CompanionAuthContext {
    const authHeader = incomingReq.headers["authorization"];
    const prefix = "Bearer ";
    if (typeof authHeader !== "string" || !authHeader.startsWith(prefix)) {
      return null;
    }
    const supplied = authHeader.slice(prefix.length);
    const expectedToken = this.options.token;
    if (typeof expectedToken === "string" && safeEqual(supplied, expectedToken)) {
      return { kind: "server" };
    }
    if (supplied.startsWith("anc_dev_")) {
      const assistant = this.assistantFor(false);
      const dev = this.companionDevices.authenticateToken(assistant?.store ?? null, supplied);
      if (dev) return { kind: "device", deviceId: dev.deviceId };
    }
    return null;
  }

  private bearerValid(incomingReq: IncomingMessage): boolean {
    return this.authenticateBearer(incomingReq) !== null;
  }

  private static readonly PROXY_TUNNEL_HEADERS = [
    "cf-connecting-ip",
    "x-forwarded-host",
    "x-forwarded-for",
    "forwarded",
    "via",
  ] as const;

  private isRemoteClientRequest(incomingReq: IncomingMessage): boolean {
    if (this.isRemoteOrTunneledRequest(incomingReq)) {
      return true;
    }
    const reqHost = normalizeHost(headerText(incomingReq, "host") ?? "");
    if (reqHost && !isLoopbackBind(reqHost)) {
      return true;
    }
    const remoteAddr = incomingReq.socket?.remoteAddress?.replace(/^::ffff:/i, "");
    if (remoteAddr && !isLoopbackBind(remoteAddr)) {
      return true;
    }
    return false;
  }

  private isRemoteOrTunneledRequest(incomingReq: IncomingMessage, opts: { isCompanionTls?: boolean } = {}): boolean {
    if (opts.isCompanionTls === true) {
      return true;
    }
    if (trustedHost(incomingReq.headers["host"], this.dynamicTrustedHosts)) {
      return true;
    }
    for (const headerName of AncillaServer.PROXY_TUNNEL_HEADERS) {
      if (incomingReq.headers[headerName] !== undefined) {
        return true;
      }
    }
    return false;
  }

  private authorized(incomingReq: IncomingMessage, opts: { isCompanionTls?: boolean } = {}): boolean {
    const activeToken = this.options.token;
    if (this.isRemoteOrTunneledRequest(incomingReq, opts)) {
      if (this.bearerValid(incomingReq)) {
        return true;
      }
      if (activeToken) {
        const sessionCookie = this.cookie(incomingReq, AncillaServer.AUTH_SESSION_COOKIE);
        if (this.verifySessionCookie(sessionCookie)) return true;
        const storedCookie = this.cookie(incomingReq, AncillaServer.AUTH_COOKIE);
        if (storedCookie !== null && safeEqual(storedCookie, activeToken)) return true;
      }
      return false;
    }
    if (!activeToken) {
      return (true);
    }
    const sessionCookie = this.cookie(incomingReq, AncillaServer.AUTH_SESSION_COOKIE);
    if (this.verifySessionCookie(sessionCookie)) {
      return (true);
    }
    const storedCookie = this.cookie(incomingReq, AncillaServer.AUTH_COOKIE);
    if (storedCookie !== null && safeEqual(storedCookie, activeToken)) {
      return (true);
    }
    if (this.bearerValid(incomingReq)) {
      return (true);
    }
    if (this.foreignOrigin(incomingReq) !== null) {
      return (false);
    }
    const requestUrl = new URL(incomingReq.url ?? "/", "http://localhost");
    const tokenParam = requestUrl.searchParams.get("token");
    return tokenParam !== null && safeEqual(tokenParam, activeToken);
  }

  private isServerAuthorized(incomingReq: IncomingMessage, opts: { isCompanionTls?: boolean } = {}): boolean {
    const bearer = this.authenticateBearer(incomingReq);
    if (bearer?.kind === "device") return false;
    if (bearer?.kind === "server") return true;
    if (this.isRemoteOrTunneledRequest(incomingReq, opts)) {
      if (!this.options.token) return false;
      const sessionCookie = this.cookie(incomingReq, AncillaServer.AUTH_SESSION_COOKIE);
      if (this.verifySessionCookie(sessionCookie)) return true;
      const storedCookie = this.cookie(incomingReq, AncillaServer.AUTH_COOKIE);
      return storedCookie !== null && safeEqual(storedCookie, this.options.token);
    }
    return this.authorized(incomingReq, opts);
  }

  /** Dedicated capability-scoped token accepted strictly on loopback `POST /api/assistant/mcp` and nowhere else. */
  get mcpCapabilityToken(): string {
    return this.assistantMcpToken;
  }

  private mcpAuthorized(incomingReq: IncomingMessage): boolean {
    if (this.foreignOrigin(incomingReq) !== null) {
      return false;
    }
    const remote = incomingReq.socket?.remoteAddress;
    if (remote && !isLoopbackBind(remote.replace(/^::ffff:/i, ""))) {
      return false;
    }
    const authHeader = incomingReq.headers["authorization"];
    const prefix = "Bearer ";
    if (typeof authHeader === "string" && authHeader.startsWith(prefix)) {
      return safeEqual(authHeader.slice(prefix.length), this.assistantMcpToken);
    }
    const mcpHeader = incomingReq.headers["x-ancilla-mcp-token"];
    return typeof mcpHeader === "string" && safeEqual(mcpHeader, this.assistantMcpToken);
  }

  private json(outgoingRes: ServerResponse, statusCode: number, responseBody: unknown): void {
    const serializedJson = JSON.stringify(responseBody);
    outgoingRes.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...FRAME_HEADERS,
    });
    outgoingRes.end(serializedJson);
  }

  private segment(rawSegment: string): string {
    const decodedValue = safeDecode(rawSegment);
    if (decodedValue === null) {
      throw new HttpError(400, "That address is not valid.");
    }
    return decodedValue;
  }

  private refuseHost(incomingReq: IncomingMessage, outgoingRes: ServerResponse): void {
    const rawHostHeader = incomingReq.headers["host"];
    const displayHost =
      typeof rawHostHeader === "string" && rawHostHeader.trim()
        ? rawHostHeader.trim().slice(0, 100).replace(/[^\x21-\x7e]/g, "?")
        : "";
    const parsedNormalized = typeof rawHostHeader === "string" ? normalizeHost(rawHostHeader) : null;
    const validHostName =
      parsedNormalized !== null && parsedNormalized.length <= MAX_HOST_NAME_LENGTH ? parsedNormalized : null;
    const configurationHint = validHostName === null ? null : `--allow-host ${validHostName}`;

    this.hostRefusals += 1;
    if (validHostName !== null) {
      this.lastRefusedHost = validHostName;
    }

    const hostLogKey = validHostName ?? (displayHost || "(none)");
    if (!this.refusedHostsLogged.has(hostLogKey) && this.refusedHostsLogged.size < MAX_REFUSED_HOSTS_LOGGED) {
      this.refusedHostsLogged.add(hostLogKey);
      const limitNotice =
        this.refusedHostsLogged.size === MAX_REFUSED_HOSTS_LOGGED ? " No more refused hosts will be logged." : "";
      let logMessage: string;
      if (configurationHint !== null) {
        logMessage = `refused a request for host ${JSON.stringify(displayHost)}; if this is your own proxy or tunnel, add ${configurationHint} (or "allowHosts" in runtime.json).`;
      } else if (displayHost) {
        logMessage = `refused a request for an unusable host name (${JSON.stringify(displayHost)}); it is not a name or address that could be allowed.`;
      } else {
        logMessage = "refused a request that names no host.";
      }
      this.log(logMessage + limitNotice);
    }

    let failureMessage: string;
    if (configurationHint !== null) {
      failureMessage = `This daemon does not answer requests for the host "${displayHost}". If it is behind a proxy or a tunnel, start the server with ${configurationHint}, or list that name under "allowHosts" in runtime.json.`;
    } else if (displayHost) {
      failureMessage = `This daemon does not answer requests for an unusable host name (${JSON.stringify(displayHost)}). A host name is letters, digits, dots and hyphens, or an IP address.`;
    } else {
      failureMessage = `This request names no host, which this daemon does not answer. Send a Host header, or start the server with --allow-host <name> (or "allowHosts" in runtime.json).`;
    }
    this.fail(outgoingRes, 403, failureMessage, "host");
  }

  private fail(
    outgoingRes: ServerResponse,
    statusCode: number,
    errMessage: string,
    errKind: string | null = null,
  ): void {
    if (!outgoingRes.headersSent) {
      this.json(outgoingRes, statusCode, { error: errMessage, kind: errKind });
    } else {
      outgoingRes.end();
    }
  }

  private async readBody(
    incomingReq: IncomingMessage,
    bodyByteLimit = MAX_BODY_BYTES,
  ): Promise<Record<string, unknown>> {
    const declaredSize = Number(incomingReq.headers["content-length"]);
    if (Number.isFinite(declaredSize) && declaredSize > bodyByteLimit) {
      throw new HttpError(413, "That request is too large.");
    }
    const rawBuffers: Buffer[] = [];
    let byteCounter = 0;
    for await (const chunk of incomingReq) {
      const buf = chunk as Buffer;
      byteCounter += buf.length;
      if (byteCounter > bodyByteLimit) {
        const errorMsg = "That request is too large.";
        throw new HttpError(413, errorMsg);
      }
      rawBuffers.push(buf);
    }
    const parsedText = Buffer.concat(rawBuffers).toString("utf8").trim();
    if (parsedText.length === 0) {
      return {} as Record<string, unknown>;
    }
    return asRecord(JSON.parse(parsedText) as unknown) ?? {};
  }
  private async route(
    incomingReq: IncomingMessage,
    outgoingRes: ServerResponse,
    opts: { isCompanionTls?: boolean } = {},
  ): Promise<void> {
    let targetUrl: URL;
    try {
      targetUrl = new URL(incomingReq.url ?? "/", "http://localhost");
    } catch {
      if (this.enforceHost && !this.isRequestHostTrusted(incomingReq, opts.isCompanionTls === true) && !this.bearerValid(incomingReq)) {
        this.refuseHost(incomingReq, outgoingRes);
        return;
      }
      this.fail(outgoingRes, 400, "That address is not valid.");
      return;
    }
    const routePath = targetUrl.pathname;
    if (
      this.enforceHost &&
      !this.isRequestHostTrusted(incomingReq, opts.isCompanionTls === true) &&
      !this.bearerValid(incomingReq) &&
      !(await this.isVerifiedTailnetServeHost(incomingReq, routePath))
    ) {
      this.refuseHost(incomingReq, outgoingRes);
      return;
    }
    const httpMethod = (incomingReq.method ?? "GET").toUpperCase();

    const isRemote = this.isRemoteOrTunneledRequest(incomingReq, opts);
    const isPairComplete = httpMethod === "POST" && routePath === "/api/companion/pair/complete";

    if (
      (this.options.allowOrigins.length === 0 || isPairComplete) &&
      crossSiteApiRequest(
        headerText(incomingReq, "sec-fetch-site"),
        isPairComplete ? undefined : headerText(incomingReq, "sec-fetch-mode"),
        routePath,
      )
    ) {
      this.fail(outgoingRes, 403, "This daemon does not answer requests started by another site.", "fetchMetadata");
      return;
    }
    if (isPairComplete && this.foreignOrigin(incomingReq) !== null) {
      this.fail(outgoingRes, 403, "This daemon does not answer that origin.");
      return;
    }
    if (!this.cors(incomingReq, outgoingRes)) {
      this.fail(outgoingRes, 403, "This daemon does not answer that origin.");
      return;
    }
    if (httpMethod === "OPTIONS") {
      outgoingRes.writeHead(204);
      outgoingRes.end();
      return;
    }
    const isMcpPost = httpMethod === "POST" && routePath === "/api/assistant/mcp";
    if (isMcpPost && (isRemote || this.authenticateBearer(incomingReq)?.kind === "device")) {
      if (isRemote || !this.mcpAuthorized(incomingReq)) {
        this.fail(outgoingRes, 401, "Missing or invalid token.");
        return;
      }
    }
    const isPublicHealth =
      (this.options.publicHealth === true || isRemote) &&
      httpMethod === "GET" &&
      routePath === "/api/health";
    const isLoginPost = httpMethod === "POST" && routePath === "/api/auth" && (!isRemote || this.options.token !== null);
    const meshAuthorized =
      isMeshPath(routePath) &&
      !this.options.cloudMode &&
      (await this.tailscaleIdentity.verifyRequest(incomingReq)).ok;
    const hasRuntimeControlHeader =
      typeof incomingReq.headers["x-ancilla-runtime-control"] === "string" &&
      incomingReq.headers["x-ancilla-runtime-control"].trim().length > 0;
    const loopbackRuntimeUnload =
      httpMethod === "POST" &&
      routePath === "/api/local-runtime/unload" &&
      !this.options.cloudMode &&
      !isRemote &&
      hasRuntimeControlHeader &&
      isLoopbackBind((incomingReq.socket?.remoteAddress ?? "").replace(/^::ffff:/i, ""));
    if (
      !isLoginPost &&
      !isPairComplete &&
      !isPublicHealth &&
      !meshAuthorized &&
      !loopbackRuntimeUnload &&
      !this.authorized(incomingReq, opts) &&
      !(isMcpPost && this.mcpAuthorized(incomingReq))
    ) {
      this.fail(outgoingRes, 401, "Missing or invalid token.");
      return;
    }
    if (!isPairComplete && !isPublicHealth) {
      const bearerAuth = this.authenticateBearer(incomingReq);
      if (bearerAuth?.kind === "device" && !isDeviceTokenPathAllowed(httpMethod, routePath)) {
        this.fail(
          outgoingRes,
          403,
          "Paired companion devices are not permitted to access this endpoint.",
          "device_scope_forbidden",
        );
        return;
      }
    }
    if (this.closed && !(httpMethod === "GET" && routePath === "/api/health")) {
      this.fail(outgoingRes, 503, "Ancilla is shutting down.");
      return;
    }
    if (routePath.startsWith("/api/")) {
      try {
        const isHandled = await this.api(httpMethod, routePath, targetUrl, incomingReq, outgoingRes, opts);
        if (!isHandled) {
          this.fail(outgoingRes, 404, "Not found.");
        }
      } catch (err) {
        const failureDetails = errorInfo(err);
        this.fail(outgoingRes, failureDetails.status, failureDetails.message, failureDetails.kind);
      }
      return;
    }
    if (this.options.staticDir && httpMethod === "GET") {
      const wasServed = await this.serveStatic(routePath, outgoingRes, incomingReq, targetUrl);
      if (wasServed) {
        return;
      }
    }
    this.fail(outgoingRes, 404, "Not found.");
  }

  private async api(
    method: string,
    path: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
    opts: { isCompanionTls?: boolean } = {},
  ): Promise<boolean> {
    if (path === "/api/auth" && method === "POST") {
      const maxPayloadBytes = Math.max(MIN_AUTH_BODY_BYTES, (this.options.token ?? "").length * 6 + 256);
      const authPayload = await this.readBody(req, maxPayloadBytes);
      if (this.options.token === null || this.options.token === undefined) {
        this.json(res, 200, { ok: true, required: false as const });
        return (true);
      }
      const suppliedToken = str(authPayload["token"]);
      if (suppliedToken === null || !safeEqual(suppliedToken, this.options.token)) {
        const mismatchError = "That token does not match this daemon.";
        throw new HttpError(401, mismatchError);
      }
      const isCrossOrigin = this.foreignOrigin(req) !== null;
      const isHttpsTransport =
        opts.isCompanionTls === true ||
        headerText(req, "x-forwarded-proto")?.toLowerCase().split(",")[0]?.trim() === "https";
      const useHmacSession = authPayload["hmacSession"] === true || this.options.hmacSessionCookies === true;
      const cookieName = useHmacSession ? AncillaServer.AUTH_SESSION_COOKIE : AncillaServer.AUTH_COOKIE;
      const cookieValue = useHmacSession ? this.issueSessionCookie(604800) : this.options.token;
      const cookieDirectives = [
        `${cookieName}=${encodeURIComponent(cookieValue)}`,
        "Path=/",
        "HttpOnly",
        "Max-Age=604800",
        isCrossOrigin ? "SameSite=None" : "SameSite=Lax",
      ];
      if (isCrossOrigin || isHttpsTransport) {
        cookieDirectives.push("Secure");
      }
      if (useHmacSession) {
        const clearAttrs = `Path=/; HttpOnly; Max-Age=0; ${
          isCrossOrigin ? "SameSite=None; Secure" : isHttpsTransport ? "SameSite=Lax; Secure" : "SameSite=Lax"
        }`;
        res.setHeader("set-cookie", [
          cookieDirectives.join("; "),
          `${AncillaServer.AUTH_COOKIE}=; ${clearAttrs}`,
        ]);
      } else {
        res.setHeader("set-cookie", cookieDirectives.join("; "));
      }
      this.json(res, 200, { ok: true, required: true as const, sessionCookie: useHmacSession });
      return (true);
    }

    if (path === "/api/auth/revoke" && method === "POST") {
      this.sessionCookieEpoch += 1;
      const isCrossOrigin = this.foreignOrigin(req) !== null;
      const isHttpsTransport =
        opts.isCompanionTls === true ||
        headerText(req, "x-forwarded-proto")?.toLowerCase().split(",")[0]?.trim() === "https";
      const clearAttrs = `Path=/; HttpOnly; Max-Age=0; ${
        isCrossOrigin ? "SameSite=None; Secure" : isHttpsTransport ? "SameSite=Lax; Secure" : "SameSite=Lax"
      }`;
      res.setHeader("set-cookie", [
        `${AncillaServer.AUTH_SESSION_COOKIE}=; ${clearAttrs}`,
        `${AncillaServer.AUTH_COOKIE}=; ${clearAttrs}`,
      ]);
      this.json(res, 200, { ok: true, revoked: true, epoch: this.sessionCookieEpoch });
      return (true);
    }

    if (path === "/api/health" && method === "GET") {
      if (!this.authorized(req, opts) || (this.options.cloudMode && !this.isServerAuthorized(req, opts))) {
        this.json(res, 200, {
          ok: true,
          closing: this.closed,
          version: ANCILLA_VERSION,
          instanceId: this.instanceId,
        });
        return (true);
      }
      const healthStatus = {
        ok: true,
        closing: this.closed,
        version: ANCILLA_VERSION,
        instanceId: this.instanceId,
        owner: {
          lock: this.ownerLock.healthLock(),
          pid: process.pid,
          startedAt: this.ownerLock.record.startedAt,
          file: this.ownerLock.file,
        },
        hosts: [...this.hosts.values()].map((h) => ({
          key: h.key,
          serverVersion: h.serverVersion,
          startedAt: h.startedAt,
        })),
        lastHostError: this.lastHostError,
        research: { ...this.researchJobs.counts(), interruptedAtBoot: this.researchInterruptedAtBoot },
        fingerprintWarnings: Object.fromEntries(this.fingerprints),
        diagnostics: {
          now: new Date().toISOString(),
          protocolErrors: this.protocolErrors,
          lastProtocolError: this.lastProtocolError,
          forwardFailures: this.forwardFailures,
          lastForwardFailure: this.lastForwardFailure,
          hostExits: { count: this.hostExits, lastExitAt: this.lastHostExitAt },
          sse: this.sse.stats(),
          hostRefusals: this.hostRefusals,
          lastRefusedHost: this.lastRefusedHost,
          unroutedByMethod: Object.fromEntries(this.unroutedByMethod),
          sessions: Object.fromEntries(
            [...this.notifyStats].map(([id, stats]) => [
              id,
              {
                lastNotificationAt: new Date(stats.lastAt).toISOString(),
                quietForMs: Date.now() - stats.lastAt,
                count: stats.count,
                byMethod: stats.byMethod,
              },
            ]),
          ),
        },
      };
      this.json(res, 200, healthStatus);
      return (true);
    }

    if (path === "/api/env" && method === "GET") {
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const environmentInfo = await this.environment(forceRefresh);
      this.json(res, 200, environmentInfo);
      return (true);
    }

    if (method === "GET" && path === "/api/setup/linux") {
      this.json(res, 200, await this.linuxSetup(url.searchParams.get("accountId") || null));
      return true;
    }
    if (method === "POST" && path === "/api/setup/linux/install") {
      if (this.options.platform !== "linux") throw new HttpError(400, "In-app Muse installation is available on Linux.");
      if (process.platform === "linux" && process.getuid?.() === 0) {
        throw new HttpError(409, "Open Ancilla as your normal desktop account to install Muse for that account.");
      }
      const configured = this.options.musePath;
      const managed = join(this.options.home, ".local", "bin", "muse");
      if (configured && configured.includes("/") && configured !== managed) {
        throw new HttpError(409, `Ancilla is configured to use Muse at “${configured}”. Restore that installation or remove musePath from Ancilla’s runtime.json to use guided installation.`);
      }
      await this.ensureLinuxMuseStorage(null);
      await this.linuxInstaller.start();
      this.envCache = null;
      this.json(res, 202, await this.linuxSetup(null));
      return true;
    }
    if (method === "DELETE" && path === "/api/setup/linux/install") {
      const attemptId = url.searchParams.get("attemptId");
      if (!attemptId) throw new HttpError(400, "attemptId is required to cancel this installation.");
      await this.linuxInstaller.cancel(attemptId);
      this.envCache = null;
      this.json(res, 200, await this.linuxSetup(null));
      return true;
    }
    if (method === "POST" && path === "/api/setup/linux/repair") {
      if (this.options.platform !== "linux") throw new HttpError(400, "This storage check is available on Linux.");
      const body = await this.readBody(req);
      const accountId = body["accountId"];
      if (accountId !== undefined && accountId !== null && typeof accountId !== "string") throw new HttpError(400, "accountId must be a string or null.");
      const diagnosis = await repairMuseStorage(await this.museStorageOptions(typeof accountId === "string" ? accountId : null));
      this.json(res, 200, await this.linuxSetup(typeof accountId === "string" ? accountId : null, diagnosis));
      return true;
    }

    if (path === "/api/events" && method === "GET") {
      const responseStream = res;
      this.serveEvents(responseStream, req, url);
      return (true);
    }

    if (path === "/api/cloud/status" && method === "GET") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may read cloud status.");
      }
      const mem = process.memoryUsage();
      const assistant = this.assistantFor(false);
      const pairedDevices = this.companionDevices.listDevices(assistant?.store ?? null);
      const activePaired = pairedDevices.filter((d) => d.revokedAt === undefined).length;
      const backupDir = this.cloudBackupDir();
      const backups = backupDir ? listLocalBackups(backupDir) : [];
      const latestBackup = backups[0] ?? null;
      const gceState = this.connectorState
        ? {
            policy: this.connectorState.registry.gcePolicy.get(),
            activeLeases: this.connectorState.registry.gceLeases.active(),
          }
        : null;
      const dbSizes: Record<string, number> = {};
      if (this.options.dataDir !== ":memory:") {
        for (const name of [DB_FILE, ASSISTANT_DB_FILE]) {
          const st = await stat(join(this.options.dataDir, name)).catch(() => null);
          if (st) dbSizes[name] = st.size;
        }
      }
      const cloudSync =
        !this.options.cloudMode &&
        (this.cloudSyncManager !== null ||
          (this.options.dataDir !== ":memory:" && existsSync(join(this.options.dataDir, "cloud-sync.json"))))
          ? this.cloudSyncFor().status()
          : null;
      this.json(res, 200, {
        ok: true,
        version: ANCILLA_VERSION,
        serverRole: this.options.cloudMode ? "cloud" : "desktop",
        cloudMode: this.options.cloudMode === true,
        requireMasterKey: this.options.requireMasterKey === true,
        encryptedSecretsActive: this.masterKey !== null,
        workspaceRoots: this.options.workspaceRoots,
        uptimeSeconds: Math.floor(process.uptime()),
        memory: {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
        },
        databases: {
          sizesBytes: dbSizes,
          assistantSchemaVersion: assistant ? assistant.store.schema().version : null,
        },
        pairedDevices: { total: pairedDevices.length, active: activePaired },
        backups: {
          dir: backupDir,
          count: backups.length,
          latest: latestBackup ? { backupId: latestBackup.backupId, bytes: latestBackup.bytes, mtimeMs: latestBackup.mtimeMs } : null,
        },
        gce: gceState,
        ...(cloudSync ? { cloudSync } : {}),
      });
      return true;
    }

    if (path === "/api/cloud/sync/status" && method === "GET") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may read cloud sync status.");
      }
      if (this.options.cloudMode) {
        this.json(res, 200, {
          ok: true,
          serverRole: "cloud",
          paired: false,
          note: "This server is the authoritative Ancilla Cloud home.",
        });
        return true;
      }
      this.json(res, 200, { ok: true, status: this.cloudSyncFor().status() });
      return true;
    }

    if (path === "/api/cloud/sync/pair" && method === "POST") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may pair with Ancilla Cloud.");
      }
      if (this.options.cloudMode) {
        throw new HttpError(409, "An Ancilla Cloud server is the authoritative home and cannot pair as a sync client.");
      }
      const pairBody = await this.readBody(req);
      const serverUrl = str(pairBody["serverUrl"]);
      const pairCode = str(pairBody["pairCode"]);
      if (!serverUrl || !pairCode) {
        throw new HttpError(400, "serverUrl and pairCode are required.");
      }
      const name = str(pairBody["name"]) ?? undefined;
      const autoSync = typeof pairBody["autoSync"] === "boolean" ? pairBody["autoSync"] : undefined;
      const intervalMs = typeof pairBody["intervalMs"] === "number" ? pairBody["intervalMs"] : undefined;
      const syncNow = typeof pairBody["syncNow"] === "boolean" ? pairBody["syncNow"] : undefined;
      try {
        const paired = await this.cloudSyncFor().pair({
          serverUrl,
          pairCode,
          ...(name !== undefined ? { name } : {}),
          ...(autoSync !== undefined ? { autoSync } : {}),
          ...(intervalMs !== undefined ? { intervalMs } : {}),
          ...(syncNow !== undefined ? { syncNow } : {}),
        });
        this.json(res, 200, { ok: true, ...paired });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const status = /serverUrl|pairCode|must use https/i.test(msg) ? 400 : 502;
        throw new HttpError(status, msg);
      }
      return true;
    }

    if (path === "/api/cloud/sync/now" && method === "POST") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may trigger cloud sync.");
      }
      if (this.options.cloudMode) {
        throw new HttpError(409, "An Ancilla Cloud server does not run desktop client sync.");
      }
      const syncBody = await this.readBody(req);
      const captureLocalTurns =
        typeof syncBody["captureLocalTurns"] === "boolean" ? syncBody["captureLocalTurns"] : undefined;
      const maxPages = typeof syncBody["maxPages"] === "number" ? syncBody["maxPages"] : undefined;
      try {
        const synced = await this.cloudSyncFor().syncNow({
          ...(captureLocalTurns !== undefined ? { captureLocalTurns } : {}),
          ...(maxPages !== undefined ? { maxPages } : {}),
        });
        this.json(res, 200, { ok: true, ...synced });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const status = /not paired/i.test(msg) ? 409 : 502;
        throw new HttpError(status, msg);
      }
      return true;
    }

    if (path === "/api/cloud/sync/queue" && method === "POST") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may queue offline cloud sync turns.");
      }
      if (this.options.cloudMode) {
        throw new HttpError(409, "An Ancilla Cloud server does not queue desktop sync turns.");
      }
      const qBody = await this.readBody(req);
      const conversationId = str(qBody["conversationId"]);
      const userText = typeof qBody["userText"] === "string" ? qBody["userText"] : "";
      const assistantText = typeof qBody["assistantText"] === "string" ? qBody["assistantText"] : "";
      if (!conversationId || (userText.trim() === "" && assistantText.trim() === "")) {
        throw new HttpError(400, "conversationId and non-empty userText or assistantText are required.");
      }
      const clientTurnId = str(qBody["clientTurnId"]) ?? undefined;
      const originAt = typeof qBody["originAt"] === "number" && Number.isFinite(qBody["originAt"]) ? qBody["originAt"] : Date.now();
      const interrupted = qBody["interrupted"] === true;
      const project = qBody["project"] === null ? null : str(qBody["project"]) ?? undefined;
      const title = str(qBody["title"]) ?? undefined;
      const queued = this.cloudSyncFor().queueOfflineTurn({
        conversationId,
        userText,
        assistantText,
        originAt,
        interrupted,
        ...(clientTurnId ? { clientTurnId } : {}),
        ...(project !== undefined ? { project } : {}),
        ...(title ? { title } : {}),
      });
      this.json(res, 200, { ok: true, ...queued });
      return true;
    }

    if (path === "/api/cloud/sync/config" && method === "PATCH") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may update cloud sync config.");
      }
      if (this.options.cloudMode) {
        throw new HttpError(409, "An Ancilla Cloud server does not configure desktop sync.");
      }
      const cfgBody = await this.readBody(req);
      const autoSync = typeof cfgBody["autoSync"] === "boolean" ? cfgBody["autoSync"] : undefined;
      const intervalMs = typeof cfgBody["intervalMs"] === "number" ? cfgBody["intervalMs"] : undefined;
      if (autoSync === undefined && intervalMs === undefined) {
        throw new HttpError(400, "Provide autoSync (boolean) or intervalMs (number).");
      }
      try {
        const status = this.cloudSyncFor().updateConfig({
          ...(autoSync !== undefined ? { autoSync } : {}),
          ...(intervalMs !== undefined ? { intervalMs } : {}),
        });
        this.json(res, 200, { ok: true, status });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new HttpError(/not paired/i.test(msg) ? 409 : 400, msg);
      }
      return true;
    }

    if (path === "/api/cloud/sync" && method === "DELETE") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may unpair from Ancilla Cloud.");
      }
      const revokeRemote = url.searchParams.get("revokeRemote") !== "false";
      const result = await this.cloudSyncFor().unpair({ revokeRemote });
      this.json(res, 200, result);
      return true;
    }

    if (path === "/api/cloud/backups" && method === "GET") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may list backups.");
      }
      const backupDir = this.cloudBackupDir();
      this.json(res, 200, {
        dir: backupDir,
        backups: backupDir ? listLocalBackups(backupDir) : [],
      });
      return true;
    }

    if (path === "/api/cloud/backup" && method === "POST") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may create backups.");
      }
      if (this.options.dataDir === ":memory:") {
        throw new HttpError(409, "Cannot snapshot an in-memory dataDir.");
      }
      const backupBody = await this.readBody(req);
      const rawKey = str(backupBody["backupKey"]) ?? process.env["ANCILLA_BACKUP_KEY"]?.trim() ?? null;
      const effectiveKey: Buffer | Uint8Array | string | null = rawKey ?? this.masterKey;
      if (!effectiveKey) {
        throw new HttpError(400, "Backup encryption requires backupKey, ANCILLA_BACKUP_KEY, or a server master key.");
      }
      const backupDir = this.cloudBackupDir()!;
      const result = createEncryptedBackup({
        dataDir: this.options.dataDir,
        outputDir: backupDir,
        backupKey: effectiveKey,
        includeEncryptedSecrets: backupBody["includeEncryptedSecrets"] === true,
      });
      this.json(res, 200, {
        ok: true,
        backupId: result.backupId,
        archiveBytes: result.archiveBytes,
        archiveSha256: result.archiveSha256,
        manifest: result.manifest,
      });
      return true;
    }

    if (path === "/api/projects" && method === "GET") {
      await this.reconcileDuplicateProjects();
      await this.resolveDefaultThreadProvider();
      const activeProjects = this.store.listProjects().map((p) => this.projectView(p));
      this.json(res, 200, { projects: activeProjects });
      return (true);
    }

    if (path === "/api/projects" && method === "POST") {
      const reqPayload = await this.readBody(req);
      const rawCwd = str(reqPayload["cwd"]);
      if (!rawCwd || !rawCwd.trim()) {
        const errorMsg = "cwd is required.";
        throw new HttpError(400, errorMsg);
      }
      const canonicalProjectCwd = await this.canonicalCwd(rawCwd, reqPayload["create"] === true);
      const addedResult = await this.addProjectFolder(canonicalProjectCwd);
      this.json(res, 200, addedResult);
      return (true);
    }

    if (path === "/api/projects" && method === "PATCH") {
      const patchBody = await this.readBody(req);
      const rawCwd = str(patchBody["cwd"]);
      if (!rawCwd || !rawCwd.trim()) {
        throw new HttpError(400, "cwd is required.");
      }
      const rawDisplayName =
        patchBody["displayName"] === null || patchBody["displayName"] === undefined
          ? null
          : typeof patchBody["displayName"] === "string"
            ? patchBody["displayName"]
            : null;
      const renamedProject = this.store.renameProject(normalizeCwd(rawCwd), rawDisplayName);
      if (!renamedProject) {
        throw new HttpError(404, "Unknown project folder.");
      }
      this.notifySessionsChange();
      this.json(res, 200, { project: this.projectView(renamedProject) });
      return (true);
    }

    if (path === "/api/projects/folder-path" && method === "PATCH") {
      const repointBody = await this.readBody(req);
      const rawOldCwd = str(repointBody["cwd"]);
      const rawNewPath = str(repointBody["path"]);
      if (!rawOldCwd || !rawNewPath || !rawNewPath.trim()) {
        throw new HttpError(400, "cwd and path are required.");
      }
      const normalizedOldCwd = normalizeCwd(rawOldCwd);
      if (!this.store.getProject(normalizedOldCwd)) {
        throw new HttpError(404, "Unknown project folder.");
      }
      const canonicalNewCwd = await this.canonicalCwd(rawNewPath, repointBody["create"] === true);
      const repointOutcome = await this.applyRepointProjectFolder(normalizedOldCwd, canonicalNewCwd);
      this.json(res, 200, repointOutcome);
      return (true);
    }

    if (path === "/api/projects/folders/promote" && method === "POST") {
      const promoteBody = await this.readBody(req);
      const rawProjectCwd = str(promoteBody["cwd"]);
      const rawFolderPath = str(promoteBody["path"]);
      if (!rawProjectCwd || !rawFolderPath || !rawFolderPath.trim()) {
        throw new HttpError(400, "cwd and path are required.");
      }
      const promoted = this.store.promoteProjectFolder(normalizeCwd(rawProjectCwd), normalizeCwd(rawFolderPath));
      this.notifySessionsChange();
      this.json(res, 200, { project: this.projectView(promoted) });
      return (true);
    }

    if (path === "/api/projects/archive-settled" && method === "POST") {
      const archiveBody = await this.readBody(req);
      const rawProjectCwd = str(archiveBody["cwd"]);
      if (!rawProjectCwd || !rawProjectCwd.trim()) {
        throw new HttpError(400, "cwd is required.");
      }
      const normalizedCwd = normalizeCwd(rawProjectCwd);
      const rootProject = this.store.projectForFolder(normalizedCwd) ?? this.store.getProject(normalizedCwd);
      if (!rootProject) {
        throw new HttpError(404, "Unknown project.");
      }
      const filterIds = Array.isArray(archiveBody["sessionIds"])
        ? new Set(archiveBody["sessionIds"].filter((item): item is string => typeof item === "string" && item.length > 0))
        : null;
      const eligibleIds: string[] = [];
      for (const folderEntry of rootProject.folders) {
        const folderProj = this.store.getProject(folderEntry.cwd);
        if (!folderProj) continue;
        for (const sess of this.store.listSessionsByProject(folderProj.id)) {
          if (
            sess.settledOverride === "settled" &&
            !this.isBusy(sess.id) &&
            !this.hasLiveResearch(sess.id) &&
            (!filterIds || filterIds.has(sess.id))
          ) {
            eligibleIds.push(sess.id);
          }
        }
      }
      const archivedCount = this.store.archiveSessions(eligibleIds);
      if (archivedCount > 0) {
        this.notifySessionsChange();
      }
      this.json(res, 200, { archivedCount });
      return (true);
    }

    if (path === "/api/projects/cloud/gdrive/folders" && method === "GET") {
      const { registry, audit } = this.connectorsFor();
      const parentId = url.searchParams.get("parentId");
      const searchQ = url.searchParams.get("q");
      const folderListing = await listGoogleDriveFolders({
        registry,
        audit,
        parentId,
        query: searchQ,
        ...(this.options.connectorFetch ? { fetchImpl: this.options.connectorFetch } : {}),
      });
      this.json(res, 200, folderListing);
      return (true);
    }

    if (path === "/api/projects/cloud/gdrive/sync" && method === "POST") {
      const syncBody = await this.readBody(req);
      const rawFolderInput = str(syncBody["folderIdOrUrl"])?.trim() ?? "";
      if (!rawFolderInput) {
        throw new HttpError(400, "folderIdOrUrl is required.");
      }
      const parsedFolderId = parseDriveFolderInput(rawFolderInput);
      if (!parsedFolderId) {
        throw new HttpError(400, "Enter a valid Google Drive folder URL or folder ID.");
      }
      const destinationPath = str(syncBody["destinationPath"])?.trim() ?? "";
      const attachToCwd = str(syncBody["attachToCwd"])?.trim() ?? "";
      const repointCwd = str(syncBody["repointCwd"])?.trim() ?? "";

      if (repointCwd) {
        const normalizedRepoint = normalizeCwd(repointCwd);
        if (!this.store.getProject(normalizedRepoint)) {
          throw new HttpError(404, "Unknown project folder.");
        }
        this.assertFolderNotBusy(normalizedRepoint);
      }
      if (attachToCwd && !this.store.getProject(normalizeCwd(attachToCwd))) {
        throw new HttpError(404, "Unknown project folder.");
      }

      const { registry, audit } = this.connectorsFor();
      let syncedDisplayCwd = "";
      const syncOutcome = await syncGoogleDriveFolderToDisk({
        registry,
        audit,
        folderId: parsedFolderId,
        ...(this.options.connectorFetch ? { fetchImpl: this.options.connectorFetch } : {}),
        resolveDestinationDir: async (folderMeta) => {
          if (destinationPath) {
            const resolvedDest = resolveUserPath(destinationPath, await this.pathContext(destinationPath));
            this.assertWorkspaceAllowed(resolvedDest.local);
            syncedDisplayCwd = normalizeCwd(resolvedDest.display);
            return resolvedDest.local;
          }
          const baseRoot =
            this.options.workspaceRoots.length > 0
              ? this.options.workspaceRoots[0]!
              : this.options.dataDir === ":memory:"
                ? join(tmpdir(), `ancilla-cloud-${this.instanceId}`)
                : resolve(this.options.dataDir);
          const defaultDir = resolve(
            baseRoot,
            "cloud-folders",
            `${sanitizeDriveSegment(folderMeta.name, "drive-folder")}-${folderMeta.id.slice(0, 8)}`,
          );
          this.assertWorkspaceAllowed(defaultDir);
          syncedDisplayCwd = normalizeCwd(defaultDir);
          return defaultDir;
        },
      });

      const finalSyncedCwd = syncedDisplayCwd || normalizeCwd(syncOutcome.localDir);
      if (repointCwd) {
        const repointed = await this.applyRepointProjectFolder(normalizeCwd(repointCwd), finalSyncedCwd);
        const combinedWarning = [syncOutcome.warning, repointed["warning"]].filter(Boolean).join(" ") || null;
        this.json(res, 200, {
          cwd: finalSyncedCwd,
          project: repointed["project"],
          syncedFiles: syncOutcome.meta.fileCount,
          warning: combinedWarning,
        });
        return (true);
      }

      if (attachToCwd) {
        const attached = await this.applyAttachProjectFolder(normalizeCwd(attachToCwd), finalSyncedCwd);
        const combinedWarning = [syncOutcome.warning, attached["warning"]].filter(Boolean).join(" ") || null;
        this.json(res, 200, {
          cwd: finalSyncedCwd,
          project: attached["project"],
          syncedFiles: syncOutcome.meta.fileCount,
          warning: combinedWarning,
        });
        return (true);
      }

      const added = await this.addProjectFolder(finalSyncedCwd);
      const combinedWarning = [syncOutcome.warning, added["warning"]].filter(Boolean).join(" ") || null;
      this.json(res, 200, {
        cwd: finalSyncedCwd,
        project: added["project"],
        syncedFiles: syncOutcome.meta.fileCount,
        warning: combinedWarning,
      });
      return (true);
    }

    if (path === "/api/projects/cloud/gdrive/resync" && method === "POST") {
      const resyncBody = await this.readBody(req);
      const rawCwd = str(resyncBody["cwd"])?.trim() ?? "";
      if (!rawCwd) {
        throw new HttpError(400, "cwd is required.");
      }
      const normalizedCwd = normalizeCwd(rawCwd);
      const localDir = await this.localRootFor(normalizedCwd);
      this.assertWorkspaceAllowed(localDir);
      const existingMeta = readCloudFolderMeta(localDir);
      if (!existingMeta) {
        throw new HttpError(400, "That folder is not linked to a Google Drive folder.");
      }
      const { registry, audit } = this.connectorsFor();
      const resynced = await syncGoogleDriveFolderToDisk({
        registry,
        audit,
        folderId: existingMeta.folderId,
        ...(this.options.connectorFetch ? { fetchImpl: this.options.connectorFetch } : {}),
        resolveDestinationDir: async () => localDir,
      });
      this.notifySessionsChange();
      this.json(res, 200, {
        cwd: normalizedCwd,
        syncedFiles: resynced.meta.fileCount,
        syncedAt: resynced.meta.syncedAt,
        warning: resynced.warning,
      });
      return (true);
    }

    if (path === "/api/projects/cloud/github/repos" && method === "GET") {
      const { registry, audit } = this.connectorsFor();
      const repoListing = await listConnectedGitHubRepos({
        registry,
        audit,
        query: url.searchParams.get("q"),
        version: ANCILLA_VERSION,
        ...(this.options.connectorFetch ? { fetchImpl: this.options.connectorFetch } : {}),
      });
      this.json(res, 200, repoListing);
      return (true);
    }

    if (path === "/api/projects/folders" && method === "POST") {
      const bodyData = await this.readBody(req);
      const rawProjectCwd = str(bodyData["cwd"]);
      const rawFolderPath = str(bodyData["path"]);
      if (!rawProjectCwd || !rawFolderPath || !rawFolderPath.trim()) {
        const missingFields = "cwd and path are required.";
        throw new HttpError(400, missingFields);
      }
      const normalizedProjectCwd = normalizeCwd(rawProjectCwd);
      if (!this.store.getProject(normalizedProjectCwd)) {
        const notFoundFolder = "Unknown project folder.";
        throw new HttpError(404, notFoundFolder);
      }
      const canonicalSubfolder = await this.canonicalCwd(rawFolderPath, bodyData["create"] === true);
      const attachOutcome = await this.applyAttachProjectFolder(normalizedProjectCwd, canonicalSubfolder);
      this.json(res, 200, attachOutcome);
      return (true);
    }

    if (path === "/api/projects/folders" && method === "DELETE") {
      const parentCwd = url.searchParams.get("cwd");
      const folderPath = url.searchParams.get("path");
      if (!parentCwd || !folderPath) {
        const missingParam = "cwd and path are required.";
        throw new HttpError(400, missingParam);
      }
      const projectRecord = this.store.removeProjectFolder(normalizeCwd(parentCwd), normalizeCwd(folderPath));
      this.notifySessionsChange();
      this.json(res, 200, { project: this.projectView(projectRecord) });
      return (true);
    }

    if (path === "/api/projects/clone" && method === "POST") {
      const cloneBody = await this.readBody(req);
      const remoteRepoUrl = str(cloneBody["url"])?.trim() ?? "";
      const targetDirectory = str(cloneBody["path"])?.trim() ?? "";
      const attachToCwd = str(cloneBody["attachToCwd"])?.trim() ?? "";
      const repointCwd = str(cloneBody["repointCwd"])?.trim() ?? "";
      if (!remoteRepoUrl || !targetDirectory) {
        const missingArgs = "url and path are required.";
        throw new HttpError(400, missingArgs);
      }
      if (
        !/^(https?:\/\/|ssh:\/\/|git:\/\/)\S+$/.test(remoteRepoUrl) &&
        !/^git@[^\s:]+:\S+$/.test(remoteRepoUrl)
      ) {
        const invalidGitUrl = "That does not look like a Git URL.";
        throw new HttpError(400, invalidGitUrl);
      }
      if (repointCwd) {
        const normalizedRepoint = normalizeCwd(repointCwd);
        if (!this.store.getProject(normalizedRepoint)) {
          throw new HttpError(404, "Unknown project folder.");
        }
        this.assertFolderNotBusy(normalizedRepoint);
      }
      if (attachToCwd && !this.store.getProject(normalizeCwd(attachToCwd))) {
        throw new HttpError(404, "Unknown project folder.");
      }
      const cloneCtx = await this.pathContext(targetDirectory);
      const resolvedCloneTarget = resolveUserPath(targetDirectory, cloneCtx);
      this.assertWorkspaceAllowed(resolvedCloneTarget.local);
      const clonedLocalCwd = normalizeCwd(await this.cloneRepository(remoteRepoUrl, targetDirectory));
      if (repointCwd) {
        const repointResult = await this.applyRepointProjectFolder(normalizeCwd(repointCwd), clonedLocalCwd);
        this.json(res, 200, repointResult);
        return (true);
      }
      if (attachToCwd) {
        const attachResult = await this.applyAttachProjectFolder(normalizeCwd(attachToCwd), clonedLocalCwd);
        this.json(res, 200, attachResult);
        return (true);
      }
      const addProjectResult = await this.addProjectFolder(clonedLocalCwd);
      this.json(res, 200, addProjectResult);
      return (true);
    }

    if (path === "/api/fs/cloud-roots" && method === "GET") {
      const pathCtx: PathContext = {
        platform: this.options.platform ?? process.platform,
        home: this.options.home ?? homedir(),
        distro: this.options.distro ?? this.envCache?.value.defaultDistro ?? null,
      };
      const roots = await discoverCloudRoots(pathCtx);
      this.json(res, 200, { roots });
      return (true);
    }

    if (path === "/api/fs/list" && method === "GET") {
      const targetDir = url.searchParams.get("path") ?? "";
      if (this.options.workspaceRoots.length > 0) {
        const effectiveTarget = targetDir.trim() || this.options.workspaceRoots[0]!;
        const pathCtx = await this.pathContext(effectiveTarget);
        const resolvedTarget = resolveUserPath(effectiveTarget, pathCtx);
        this.assertWorkspaceAllowed(resolvedTarget.local);
        const dirContents = await listDirectory(resolvedTarget.local, pathCtx);
        this.json(res, 200, dirContents);
        return (true);
      }
      const pathCtx = await this.pathContext(targetDir);
      const dirContents = await listDirectory(targetDir, pathCtx);
      this.json(res, 200, dirContents);
      return (true);
    }

    if (path.indexOf("/api/files/") === 0) {
      return (this.files(method, path, url, req, res));
    }

    if (path === "/api/fs/reveal" && method === "POST") {
      if (this.options.cloudMode) {
        throw new HttpError(403, "Local OS folder reveal is disabled in cloud mode.");
      }
      const revealBody = await this.readBody(req);
      const userTargetPath = str(revealBody["path"]);
      if (!userTargetPath) {
        const requiredPath = "path is required.";
        throw new HttpError(400, requiredPath);
      }
      const resolvedPath = resolveUserPath(userTargetPath, await this.pathContext(userTargetPath));
      this.assertWorkspaceAllowed(resolvedPath.local);
      const directoryStat = await stat(resolvedPath.local).catch(() => null);
      if (!directoryStat?.isDirectory()) {
        const folderNotFound = "That folder does not exist.";
        throw new HttpError(404, folderNotFound);
      }
      await this.opener(resolvedPath.local, "files");
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/projects" && method === "DELETE") {
      const cwdParam = url.searchParams.get("cwd");
      if (!cwdParam) {
        const requiredCwd = "cwd is required.";
        throw new HttpError(400, requiredCwd);
      }
      this.store.setHidden(cwdParam, true);
      this.notifySessionsChange();
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/projects/order" && method === "PATCH") {
      const orderBody = await this.readBody(req);
      const cwdList = orderBody["cwds"];
      if (!Array.isArray(cwdList)) {
        const requiredCwds = "cwds is required.";
        throw new HttpError(400, requiredCwds);
      }
      const validCwds = cwdList
        .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        .map(normalizeCwd);
      this.store.setProjectOrder(validCwds);
      this.notifySessionsChange();
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/projects/pin" && method === "PATCH") {
      const pinBody = await this.readBody(req);
      const targetCwd = str(pinBody["cwd"]);
      if (!targetCwd) {
        const requiredCwd = "cwd is required.";
        throw new HttpError(400, requiredCwd);
      }
      this.store.upsertProject(targetCwd);
      this.store.setPinned(targetCwd, pinBody["pinned"] === true);
      this.notifySessionsChange();
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/slash" && method === "GET") {
      const workspaceCwd = normalizeCwd(url.searchParams.get("cwd") ?? "");
      const sessionParam = url.searchParams.get("sessionId");
      const skillListing = await this.listSkills(workspaceCwd, sessionParam);
      this.json(res, 200, { skills: skillListing.skills, error: skillListing.error });
      return (true);
    }

    if (path === "/api/slash/skill" && method === "GET") {
      const skillIdentifier = url.searchParams.get("id");
      if (!skillIdentifier) {
        const missingId = "id is required.";
        throw new HttpError(400, missingId);
      }
      const workspaceCwd = normalizeCwd(url.searchParams.get("cwd") ?? "");
      const fetchedContent = await this.skillBody(workspaceCwd, skillIdentifier);
      this.json(res, 200, { id: skillIdentifier, body: fetchedContent });
      return (true);
    }

    if (path === "/api/sessions" && method === "GET") {
      const filterCwd = url.searchParams.get("cwd");
      const shouldIncludeArchived = url.searchParams.get("archived") === "1";
      const scope = url.searchParams.get("scope");
      if (scope !== null && scope !== "general" && scope !== "project") throw new HttpError(400, "Unknown conversation scope.");
      if (scope === "general" && filterCwd) throw new HttpError(400, "A general history search cannot specify a project folder.");
      const targetProjects = filterCwd !== null || scope === "general"
        ? [this.store.getProject(filterCwd ?? "")].filter((p): p is NonNullable<typeof p> => p !== null)
        : this.store.listFolders({ includeGeneral: scope !== "project" });
      const sessionSummaries = targetProjects.flatMap((proj) =>
        this.store
          .listSessionsByProject(proj.id, { includeArchived: shouldIncludeArchived })
          .map((sessionRecord) => this.summary(sessionRecord, proj.cwd)),
      );
      this.json(res, 200, { sessions: sessionSummaries });
      return (true);
    }

    if (path === "/api/discover" && method === "POST") {
      const discoverPayload = await this.readBody(req);
      const targetCwd = str(discoverPayload["cwd"]) ?? undefined;
      const discoveredSessions = await this.discover(targetCwd);
      this.json(res, 200, { sessions: discoveredSessions });
      return (true);
    }

    if (path === "/api/sessions" && method === "POST") {
      const createSessionPayload = await this.readBody(req);
      const scope = createSessionPayload["scope"];
      if (scope !== undefined && scope !== "general" && scope !== "project") {
        throw new HttpError(400, "Unknown conversation scope.");
      }
      const rawCwd = str(createSessionPayload["cwd"])?.trim() ?? "";
      if (scope === "general" && createSessionPayload["cwd"] != null) {
        throw new HttpError(400, "A general thread cannot specify a project folder.");
      }
      if (scope !== "general" && !rawCwd) {
        const missingCwd = "cwd is required.";
        throw new HttpError(400, missingCwd);
      }
      const approvalModeCandidate = createSessionPayload["approvalMode"];
      if (
        approvalModeCandidate !== undefined &&
        approvalModeCandidate !== null &&
        !isApprovalMode(approvalModeCandidate)
      ) {
        const invalidMode = "Unknown approvalMode.";
        throw new HttpError(400, invalidMode);
      }
      const accountCandidate = createSessionPayload["accountId"];
      if (
        accountCandidate !== undefined &&
        accountCandidate !== null &&
        typeof accountCandidate !== "string"
      ) {
        const invalidAccount = "accountId must be a string.";
        throw new HttpError(400, invalidAccount);
      }
      const providerCandidate = createSessionPayload["providerId"];
      if (
        providerCandidate !== undefined &&
        providerCandidate !== null &&
        !isProviderId(providerCandidate)
      ) {
        const invalidProvider = "Unknown providerId.";
        throw new HttpError(400, invalidProvider);
      }
      const normalizedWorkspaceCwd = normalizeCwd(rawCwd);
      if (normalizedWorkspaceCwd) this.assertWorkspaceAllowed(normalizedWorkspaceCwd);
      if (providerCandidate === undefined || providerCandidate === null || createSessionPayload["useThreadDefault"] === true) {
        await this.resolveDefaultThreadProvider();
      }
      const defaults = this.threadProvider(normalizedWorkspaceCwd);
      if (createSessionPayload["useThreadDefault"] === true &&
          (providerCandidate !== defaults.providerId || accountCandidate !== defaults.accountId)) {
        throw new HttpError(409, "The new-thread provider changed. Review the current selection and send again.");
      }
      const selectedProvider =
        providerCandidate !== undefined && providerCandidate !== null
          ? providerCandidate
          : defaults.providerId;
      const selectedAccount =
        accountCandidate !== undefined
          ? (typeof accountCandidate === "string" && accountCandidate.length > 0 ? accountCandidate : null)
          : (selectedProvider === defaults.providerId ? defaults.accountId : null);

      const createdSession = await this.startSession(
        normalizedWorkspaceCwd,
        approvalModeCandidate === undefined || approvalModeCandidate === null
          ? undefined
          : (approvalModeCandidate as ApprovalMode),
        str(createSessionPayload["modelId"]) ?? undefined,
        selectedAccount,
        selectedProvider,
      );
      this.json(res, 200, { session: createdSession });
      return (true);
    }

    const proxyRouteMatch = path.match(/^\/api\/sessions\/([^/]+)\/shell-proxy$/);
    if (proxyRouteMatch && method === "POST") {
      const targetSessionId = this.segment(proxyRouteMatch[1] as string);
      const shellPayload = await this.readBody(req);
      const shellCmd = str(shellPayload["command"])?.trim();
      if (!shellCmd) {
        const missingCmd = "command is required.";
        throw new HttpError(400, missingCmd);
      }
      const sessionRecord = this.store.findSession(targetSessionId);
      if (!sessionRecord) {
        const notFoundSession = "Unknown session.";
        throw new HttpError(404, notFoundSession);
      }
      const execResult = await this.runInWorkspace(sessionRecord.cwd, shellCmd);
      if (this.storeClosed) {
        const closingMsg = "Ancilla is shutting down.";
        throw new HttpError(503, closingMsg);
      }
      const recordedRun = this.store.addShellRun({
        id: randomUUID(),
        sessionId: targetSessionId,
        command: shellCmd,
        exitCode: execResult.exitCode,
        output: execResult.output,
        truncated: execResult.truncated,
        durationMs: execResult.durationMs,
        at: nowIso(),
      });
      this.store.updateSession(targetSessionId, { activityAt: nowIso() });
      this.emit("ancilla", { type: "shell-run", sessionId: targetSessionId, run: recordedRun });
      this.json(res, 200, { run: recordedRun });
      return (true);
    }

    const outputRouteMatch = path.match(/^\/api\/sessions\/([^/]+)\/output$/);
    if (outputRouteMatch && method === "GET") {
      const targetSessionId = this.segment(outputRouteMatch[1] as string);
      const queryItemId = url.searchParams.get("itemId");
      const queryOutputRef = url.searchParams.get("outputRef");
      if (!queryItemId || !queryOutputRef) {
        const missingOutputParams = "itemId and outputRef are required.";
        throw new HttpError(400, missingOutputParams);
      }
      const rawOffset = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
      const rawLength = Number.parseInt(url.searchParams.get("length") ?? String(OUTPUT_PAGE_BYTES), 10);
      const sessionManager = await this.managerForSession(targetSessionId);
      const outputRange = await sessionManager.readItemOutput(targetSessionId, queryItemId, queryOutputRef, {
        offsetBytes: Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0,
        lengthBytes:
          Number.isFinite(rawLength) && rawLength > 0 ? Math.min(rawLength, OUTPUT_PAGE_BYTES) : OUTPUT_PAGE_BYTES,
      });
      this.json(res, 200, { output: outputRange });
      return (true);
    }

    const sessionActionMatch = path.match(
      /^\/api\/sessions\/([^/]+)(?:\/(resume|model|approval-mode|compact|shell|fork|effort|goal|subagent|tasks|workflow))?$/,
    );
    if (sessionActionMatch) {
      const targetSessionId = this.segment(sessionActionMatch[1] as string);
      const routeAction = sessionActionMatch[2];

      if (!routeAction && method === "DELETE") {
        const sessionRecord = this.store.findSession(targetSessionId);
        if (!sessionRecord) {
          throw new HttpError(404, "Unknown session.");
        }
        if (this.isBusy(targetSessionId) || this.hasLiveResearch(targetSessionId) || this.orchestratorJobs?.hasLiveRun(targetSessionId)) {
          throw new HttpError(409, "Stop the running turn before deleting this thread.");
        }
        this.live.delete(targetSessionId);
        const deletedHostKey = this.sessionHosts.get(targetSessionId);
        if (deletedHostKey) {
          this.hosts.get(deletedHostKey)?.handle.forgetSession?.(targetSessionId);
        }
        this.sessionHosts.delete(targetSessionId);
        this.sessionListeners.delete(targetSessionId);
        this.modelTrials.delete(targetSessionId);
        this.effortApplied.delete(targetSessionId);
        this.approvalModeApplied.delete(targetSessionId);
        this.notifyStats.delete(targetSessionId);
        this.orchestratorJobs?.clearSessionPolicy(targetSessionId);
        // Cryptographic erasure cascade: erase any Harbor-distilled procedural skills linked to this thread's orchestrator runs.
        const assistantSvc = this.assistantFor(false);
        if (assistantSvc) {
          for (const run of this.store.listOrchestratorRuns(targetSessionId)) {
            try {
              assistantSvc.store.eraseProceduralSkillsByRunId(run.id, "session deleted");
            } catch {
              /* best-effort cascade */
            }
          }
        }
        this.store.deleteSession(targetSessionId);
        this.notifySessionsChange();
        this.json(res, 200, { ok: true as const });
        return (true);
      }

      if (!routeAction && method === "PATCH") {
        const patchPayload = await this.readBody(req);
        const sessionRecord = this.store.findSession(targetSessionId);
        if (!sessionRecord) {
          const sessionErr = "Unknown session.";
          throw new HttpError(404, sessionErr);
        }
        const rawTargetCwd = typeof patchPayload["cwd"] === "string" ? patchPayload["cwd"].trim() : "";
        let effectiveCwd = sessionRecord.cwd;

        if (rawTargetCwd) {
          const canonicalTargetCwd = await this.canonicalCwd(rawTargetCwd, patchPayload["create"] === true);
          if (canonicalTargetCwd !== sessionRecord.cwd) {
            if (this.isBusy(targetSessionId) || this.hasLiveResearch(targetSessionId)) {
              throw new HttpError(409, "Stop the running turn before moving this thread to another folder.");
            }
            const movedSession = this.store.moveSession(targetSessionId, canonicalTargetCwd);
            effectiveCwd = movedSession?.cwd ?? canonicalTargetCwd;
            await this.detachSessionsFromOldHosts(
              [movedSession?.session ?? sessionRecord.session],
              effectiveCwd,
            );
          }
        }

        const newTitle =
          typeof patchPayload["title"] === "string" ? patchPayload["title"].trim().slice(0, 200) : undefined;
        const newSettled =
          typeof patchPayload["settled"] === "boolean" ? patchPayload["settled"] : undefined;

        const hasProviderPatch =
          typeof patchPayload["providerId"] === "string" && patchPayload["providerId"].trim().length > 0;
        const hasAccountPatch = "accountId" in patchPayload;
        let nextProviderId: ProviderId | undefined;
        let nextAccountId: string | null | undefined;
        let modelResetPatch: { modelId: string | null; chosenModelId: string | null } | undefined;

        if (hasProviderPatch || hasAccountPatch) {
          const rawProvider = hasProviderPatch ? (patchPayload["providerId"] as string).trim() : sessionRecord.session.providerId;
          if (!isProviderId(rawProvider)) throw new HttpError(400, "Unknown providerId.");
          const targetProv = rawProvider;
          const rawAcct = hasAccountPatch ? patchPayload["accountId"]
            : targetProv === sessionRecord.session.providerId ? sessionRecord.session.accountId : null;
          if (rawAcct !== null && rawAcct !== undefined && typeof rawAcct !== "string") {
            throw new HttpError(400, "accountId must be a string or null.");
          }
          const targetAcct = typeof rawAcct === "string" && rawAcct.trim().length > 0 ? rawAcct.trim() : null;
          await this.validateProviderAccount(targetProv, targetAcct, 404);

          const currentProv = this.normalizeProviderId(sessionRecord.session.providerId);
          const providerChanged = targetProv !== currentProv;
          const accountChanged = targetAcct !== sessionRecord.session.accountId;
          if (providerChanged || accountChanged) {
            if (this.isBusy(targetSessionId) || this.hasLiveResearch(targetSessionId)) {
              throw new HttpError(409, "Stop the running turn before switching providers or accounts.");
            }
            const explicitModel =
              typeof patchPayload["modelId"] === "string" && patchPayload["modelId"].trim().length > 0
                ? (patchPayload["modelId"] as string).trim()
                : null;
            const acctRecord = targetAcct ? this.store.getProviderAccount(targetAcct) : null;
            const resolvedNextModel =
              explicitModel ??
              (providerChanged || targetProv === "api"
                ? (targetProv === "api" ? (acctRecord?.defaultModelId ?? null) : null)
                : sessionRecord.session.modelId);

            if (targetProv !== "muse") {
              const existingEvents = this.store.listSessionEvents(targetSessionId);
              const localWorkspace = await this.localRootFor(effectiveCwd);
              if (!existingEvents.some((ev) => ev.method === "session/started")) {
                let priorTranscriptItems: Record<string, unknown>[] = [];
                if (currentProv === "muse" && sessionRecord.session.turnCount > 0) {
                  const loaded = await this.loadTranscript(targetSessionId, false).catch(() => null);
                  const rawItems = asRecord(loaded)?.["items"];
                  if (Array.isArray(rawItems)) {
                    priorTranscriptItems = rawItems
                      .map((it) => asRecord(it))
                      .filter(
                        (it): it is Record<string, unknown> =>
                          it !== null && (it["kind"] === "userMessage" || it["kind"] === "agentMessage"),
                      );
                  }
                }
                const approvalMode = this.store.getYoloSettings().enabled ? "never" : "onRequest";
                this.store.appendSessionEvent(targetSessionId, "session/started", {
                  sessionId: targetSessionId,
                  session: {
                    sessionId: targetSessionId,
                    providerId: targetProv,
                    status: "idle",
                    activeTurnId: null,
                    modelId: resolvedNextModel,
                    approvalMode: { mode: approvalMode },
                    workspaceRoot: localWorkspace,
                    turnCount: sessionRecord.session.turnCount,
                    createdAt: sessionRecord.session.createdAt,
                    updatedAt: nowIso(),
                  },
                });
                for (let idx = 0; idx < priorTranscriptItems.length; idx += 1) {
                  const item = priorTranscriptItems[idx]!;
                  const itemId = str(item["itemId"]) ?? `migrated_${idx + 1}`;
                  this.store.appendSessionEvent(targetSessionId, "item/completed", {
                    sessionId: targetSessionId,
                    turnId: str(item["turnId"]) ?? "migrated_turn",
                    item: { ...item, itemId },
                  });
                }
              } else {
                this.store.appendSessionEvent(targetSessionId, "session/workspaceChanged", {
                  sessionId: targetSessionId,
                  workspaceRoot: localWorkspace,
                });
                if (providerChanged) {
                  this.store.appendSessionEvent(targetSessionId, "session/providerChanged", {
                    sessionId: targetSessionId,
                    providerId: targetProv,
                    accountId: targetAcct,
                    ...(resolvedNextModel === null ? { modelId: null } : {}),
                  });
                }
                if (resolvedNextModel) {
                  this.store.appendSessionEvent(targetSessionId, "session/modelChanged", {
                    sessionId: targetSessionId,
                    modelId: resolvedNextModel,
                    source: "user",
                  });
                }
              }
            }

            await this.detachSessionsFromOldHosts([sessionRecord.session], effectiveCwd);
            nextProviderId = targetProv;
            nextAccountId = targetAcct;
            if (providerChanged || targetProv === "api" || explicitModel !== null) {
              modelResetPatch = { modelId: resolvedNextModel, chosenModelId: explicitModel };
              this.modelTrials.delete(targetSessionId);
            }
          }
        }

        if (newSettled === true && this.isBusy(targetSessionId)) {
          const busyErr = "Stop the running turn and answer its requests before settling this thread.";
          throw new HttpError(409, busyErr);
        }

        const shelvingKind =
          patchPayload["archived"] === true ? "archiving" : newSettled === true ? "settling" : null;
        const checkLiveResearch = (): void => {
          if (shelvingKind && this.hasLiveResearch(targetSessionId)) {
            const researchErr = `This thread has a research run in progress. Stop it, or wait for it to finish, before ${shelvingKind} the thread.`;
            throw new HttpError(409, researchErr);
          }
        };
        checkLiveResearch();
        if (newTitle && newTitle !== sessionRecord.session.title) {
          await this.renameInMuse(targetSessionId, newTitle);
        }
        checkLiveResearch();

        const updatedRecord = this.store.updateSession(targetSessionId, {
          ...(newTitle ? { title: newTitle, titleSource: "user" as const } : {}),
          ...(typeof patchPayload["archived"] === "boolean" ? { archived: patchPayload["archived"] } : {}),
          ...(nextProviderId !== undefined ? { providerId: nextProviderId } : {}),
          ...(nextAccountId !== undefined ? { accountId: nextAccountId } : {}),
          ...(modelResetPatch ? modelResetPatch : {}),
          ...(newSettled === true
            ? { settledOverride: "settled" as const, settledAt: nowIso(), unsettledAt: null }
            : {}),
          ...(newSettled === false
            ? { settledOverride: "active" as const, settledAt: null, unsettledAt: nowIso() }
            : {}),
        });
        this.notifySessionsChange();
        this.json(res, 200, {
          session: updatedRecord ? this.summary(updatedRecord, effectiveCwd) : null,
        });
        return (true);
      }

      if (Boolean(routeAction) && method === "POST") {
        const actionPayload = await this.readBody(req);
        if (routeAction === "resume") {
          const forceRefresh = actionPayload["refresh"] === true;
          const transcriptData = await this.loadTranscript(targetSessionId, forceRefresh);
          this.json(res, 200, transcriptData);
          return (true);
        }

        const activeManager = await this.managerForSession(targetSessionId);

        if (routeAction === "model") {
          if (!("model" in actionPayload)) {
            const missingModel = "model is required.";
            throw new HttpError(400, missingModel);
          }
          await this.setThreadModel(targetSessionId, actionPayload["model"], activeManager);
          this.json(res, 200, { ok: true as const });
          return (true);
        }

        if (routeAction === "compact") {
          const rawResult = await this.holdingHost(() => activeManager.compactSession(targetSessionId));
          const rec = asRecord(rawResult);
          const outcome =
            typeof rec?.["outcome"] === "string"
              ? rec["outcome"]
              : typeof rec?.["status"] === "string"
                ? rec["status"]
                : rec?.["ok"] === false
                  ? "failed"
                  : "compacted";
          const compactionResult = rec
            ? {
                ...rec,
                ok: typeof rec["ok"] === "boolean" ? rec["ok"] : outcome !== "failed",
                outcome,
                status: typeof rec["status"] === "string" ? rec["status"] : outcome,
                reason: typeof rec["reason"] === "string" ? rec["reason"] : null,
              }
            : rawResult;
          this.json(res, 200, { result: compactionResult });
          return (true);
        }

        if (routeAction === "shell") {
          const shellCommandText = str(actionPayload["command"])?.trim();
          if (!shellCommandText) {
            const missingCmd = "command is required.";
            throw new HttpError(400, missingCmd);
          }
          this.wake(targetSessionId);
          await activeManager.userShell(targetSessionId, shellCommandText);
          this.store.updateSession(targetSessionId, { activityAt: nowIso() });
          this.json(res, 200, { ok: true as const });
          return (true);
        }

        if (routeAction === "fork") {
          const forkedSession = await this.holdingHost(() => this.forkSession(targetSessionId, activeManager));
          this.json(res, 200, { session: forkedSession });
          return (true);
        }

        if (routeAction === "effort") {
          const chosenEffort = actionPayload["reasoningEffort"];
          if (!isReasoningEffortOrNull(chosenEffort)) {
            const effortErr = "Unknown reasoningEffort.";
            throw new HttpError(400, effortErr);
          }
          await activeManager.setReasoningEffort(targetSessionId, chosenEffort);
          this.effortApplied.set(targetSessionId, chosenEffort);
          this.json(res, 200, { ok: true as const });
          return (true);
        }

        if (routeAction === "goal") {
          const targetGoalAction = actionPayload["action"];
          if (!isGoalAction(targetGoalAction)) {
            const goalErr = "Unknown goal action.";
            throw new HttpError(400, goalErr);
          }
          const goalObjective = str(actionPayload["objective"])?.trim();
          if ((targetGoalAction === "set" || targetGoalAction === "edit") && !goalObjective) {
            const objErr = "An objective is required.";
            throw new HttpError(400, objErr);
          }
          this.wake(targetSessionId);
          const goalAck = await activeManager.goal(targetSessionId, targetGoalAction, goalObjective);
          this.store.updateSession(targetSessionId, { activityAt: nowIso() });
          this.json(res, 200, { turnId: goalAck.turnId });
          return (true);
        }

        if (routeAction === "subagent") {
          const targetSubagentAction = actionPayload["action"];
          const targetSubagentId = str(actionPayload["subagentId"]);
          if (!isSubagentAction(targetSubagentAction) || !targetSubagentId) {
            const subagentErr = "A known subagent action and a subagentId are required.";
            throw new HttpError(400, subagentErr);
          }
          const messageText = str(actionPayload["body"])?.trim();
          if (
            (targetSubagentAction === "sendMessage" || targetSubagentAction === "followupTask") &&
            !messageText
          ) {
            const msgErr = "A message is required.";
            throw new HttpError(400, msgErr);
          }
          await activeManager.subagent(targetSessionId, targetSubagentAction, targetSubagentId, {
            reason: str(actionPayload["reason"]) ?? undefined,
            body: messageText,
          });
          this.json(res, 200, { ok: true as const });
          return (true);
        }

        if (routeAction === "tasks") {
          const taskOp = actionPayload["action"];
          const targetTaskId = str(actionPayload["taskId"]);
          if (taskOp === "stopAll") {
            await activeManager.stopAllTasks(targetSessionId);
          } else if ((taskOp === "background" || taskOp === "stop") && targetTaskId) {
            await (taskOp === "background"
              ? activeManager.backgroundTask(targetSessionId, targetTaskId)
              : activeManager.stopTask(targetSessionId, targetTaskId));
          } else {
            const taskErr = "Use background or stop with a taskId, or stopAll.";
            throw new HttpError(400, taskErr);
          }
          this.json(res, 200, { ok: true as const });
          return (true);
        }

        if (routeAction === "workflow") {
          const workflowOp = actionPayload["action"];
          const targetWorkflowRunId = str(actionPayload["workflowRunId"]);
          if (!targetWorkflowRunId) {
            const missingRunId = "workflowRunId is required.";
            throw new HttpError(400, missingRunId);
          }
          if (workflowOp === "cancel") {
            await activeManager.cancelWorkflow(targetSessionId, targetWorkflowRunId);
          } else if (isWorkflowChildAction(workflowOp)) {
            const targetChildId = str(actionPayload["childId"]);
            const currentAttempt = actionPayload["attempt"];
            if (
              !targetChildId ||
              typeof currentAttempt !== "number" ||
              !Number.isInteger(currentAttempt) ||
              currentAttempt < 1
            ) {
              const childErr = "childId and the child's current attempt are required.";
              throw new HttpError(400, childErr);
            }
            await activeManager.controlWorkflowChild(
              targetSessionId,
              targetWorkflowRunId,
              targetChildId,
              currentAttempt,
              workflowOp,
            );
          } else {
            const invalidOp = "Use cancel, skip or retry.";
            throw new HttpError(400, invalidOp);
          }
          this.json(res, 200, { ok: true as const });
          return (true);
        }

        const requestedApprovalMode = actionPayload["mode"];
        if (!isApprovalMode(requestedApprovalMode)) {
          const invalidModeErr = "Unknown mode.";
          throw new HttpError(400, invalidModeErr);
        }
        await activeManager.setSessionApprovalMode(targetSessionId, requestedApprovalMode);
        this.json(res, 200, { ok: true as const });
        return (true);
      }
    }

    if (path === "/api/plan-usage" && method === "GET") {
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const planUsageData = await this.readPlanUsage(forceRefresh);
      this.json(res, 200, planUsageData);
      return (true);
    }

    if (path === "/api/title-settings" && method === "GET") {
      const activeTitleSettings = this.store.getTitleSettings();
      this.json(res, 200, activeTitleSettings);
      return (true);
    }

    if (isConnectorPath(path)) {
      const { registry, audit } = this.connectorsFor();
      this.sendAssistant(res, await handleConnectors({ registry, audit, assistant: () => this.assistantFor(true), project: () => null }, { method, path, query: url.searchParams, body: () => this.readBody(req) }));
      return true;
    }
    if (isSentinelPath(path)) {
      if (this.options.cloudMode) {
        throw new HttpError(403, "Desktop Sentinel is disabled in cloud mode.");
      }
      this.sendAssistant(res, await this.sentinelHostFor().handle({ method, path, query: url.searchParams, body: () => this.readBody(req) }));
      return true;
    }
    if (path === "/api/assistant/mcp" && method === "POST") {
      const rpc = await this.readBody(req);
      const id = rpc["id"] ?? null;
      const rpcMethod = str(rpc["method"]) ?? "";
      const params = asRecord(rpc["params"]) ?? {};
      if (rpc["id"] === undefined && rpcMethod.startsWith("notifications/")) {
        res.writeHead(202, {
          "cache-control": "no-store",
          ...FRAME_HEADERS,
        });
        res.end();
        return true;
      }
      if (rpcMethod === "ping") {
        this.json(res, 200, { jsonrpc: "2.0", id, result: {} });
        return true;
      }
      if (rpcMethod === "initialize") {
        this.json(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "ancilla-assistant-mcp", version: ANCILLA_VERSION },
          },
        });
        return true;
      }
      if (rpcMethod === "tools/list") {
        this.json(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              {
                name: "assistant_recall",
                description: "Read-only query against the user's local Ancilla memory and project constraints.",
                inputSchema: {
                  type: "object",
                  properties: {
                    query: { type: "string" },
                    project: { type: "string" },
                  },
                  required: ["query"],
                },
              },
              {
                name: "delegate_dag_task",
                description: "Queue a capability-typed multi-step DAG task in Ancilla's executive (writes stay gated by user policy).",
                inputSchema: {
                  type: "object",
                  properties: {
                    goal: { type: "string" },
                    cwd: { type: "string" },
                    allowWrites: { type: "boolean" },
                    connectors: { type: "array", items: { type: "string" } },
                    urls: { type: "array", items: { type: "string" } },
                    steps: { type: "array", items: { type: "object" } },
                  },
                  required: ["goal", "cwd"],
                },
              },
              ...toMcpToolDefinitions(getMachineToolDefinitions({ surface: "mcp" })),
            ],
          },
        });
        return true;
      }
      if (rpcMethod === "tools/call") {
        const toolName = str(params["name"]) ?? "";
        const toolArgs = asRecord(params["arguments"]) ?? {};
        if (toolName === "assistant_recall") {
          const svc = this.assistantFor(false);
          const q = str(toolArgs["query"]) ?? "";
          const rawProj = str(toolArgs["project"]);
          const proj = rawProj ? normalizeCwd(rawProj) : undefined;
          let recalledText: string | null = null;
          if (svc && svc.store.getProfile().enabled) {
            recalledText = await svc.taskContext({
              text: q,
              sessionId: str(toolArgs["sessionId"]) ?? null,
              project: proj ?? "",
              account: str(toolArgs["account"]) ?? null,
            });
            if (recalledText === null) {
              recalledText = svc.store.retrieve({ text: q, ...(proj ? { project: proj } : {}) }).text || "(No matching saved memory.)";
            }
          }
          this.json(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: recalledText ?? "(Assistant memory is not enabled.)" }],
            },
          });
          return true;
        }
        if (toolName === "delegate_dag_task") {
          const svc = this.assistantFor(true);
          if (!svc?.executive) {
            this.json(res, 200, {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "Assistant executive is unavailable." },
            });
            return true;
          }
          try {
            const { parseTaskSpec } = await import("./assistant/tasks.js");
            const { buildPrivilegedPlan } = await import("./assistant/planner.js");
            const rawGoal = str(toolArgs["goal"]) ?? "";
            const rawCwd = str(toolArgs["cwd"]) ?? "";
            const allowWrites = toolArgs["allowWrites"] === true;
            const explicitSteps = Array.isArray(toolArgs["steps"]) ? toolArgs["steps"] : undefined;
            const connectors = Array.isArray(toolArgs["connectors"])
              ? toolArgs["connectors"].filter((c): c is string => typeof c === "string")
              : undefined;
            const urls = Array.isArray(toolArgs["urls"])
              ? toolArgs["urls"].filter((u): u is string => typeof u === "string")
              : undefined;
            const verifyCommand =
              toolArgs["verifyCommand"] && typeof toolArgs["verifyCommand"] === "object"
                ? (toolArgs["verifyCommand"] as { program: string; args?: string[] })
                : null;
            const plannedSteps =
              explicitSteps ??
              (connectors || urls || verifyCommand
                ? buildPrivilegedPlan({
                    goal: rawGoal,
                    cwd: rawCwd,
                    allowWrites,
                    connectors,
                    urls,
                    verifyCommand,
                    store: svc.store,
                  })
                : undefined);
            const spec = parseTaskSpec(
              {
                goal: rawGoal,
                cwd: rawCwd,
                allowWrites,
                ...(plannedSteps ? { steps: plannedSteps } : {}),
              },
              svc.store.getProfile(),
              (c) => svc.projectKey(c),
            );
            const created = svc.executive.create(spec);
            this.json(res, 200, {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ taskId: created.id, status: created.status, title: created.title }) }],
              },
            });
          } catch (err) {
            this.json(res, 200, {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
            });
          }
          return true;
        }
        if (this.closed) {
          this.json(res, 200, {
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "Server is shutting down." },
          });
          return true;
        }
        const rawMachineArgs = params["arguments"] === undefined ? {} : params["arguments"];
        const argRec = asRecord(rawMachineArgs);
        const headerSessionId = headerText(req, "x-ancilla-session-id")?.trim() || null;
        const toolLower = toolName.trim().toLowerCase();
        const isTerminalSessionCall =
          toolLower === "machine_terminal_session" ||
          toolLower === "terminal_session" ||
          toolLower === "pty_session" ||
          toolLower === "shell_session";
        const mcpSessionId =
          headerSessionId ??
          str(params["sessionId"]) ??
          str(argRec?.["ancillaSessionId"]) ??
          (!isTerminalSessionCall ? str(argRec?.["sessionId"]) : null) ??
          null;
        const leaseTimeoutMs =
          typeof argRec?.["leaseTimeoutMs"] === "number" &&
          Number.isFinite(argRec["leaseTimeoutMs"]) &&
          argRec["leaseTimeoutMs"] >= 0
            ? argRec["leaseTimeoutMs"]
            : undefined;
        const noWait = typeof argRec?.["noWait"] === "boolean" ? argRec["noWait"] : undefined;

        let mcpCtx: ReturnType<typeof createMcpMachineContext>;
        if (mcpSessionId) {
          const found = this.store.findSession(mcpSessionId);
          if (!found) {
            this.json(res, 200, {
              jsonrpc: "2.0",
              id,
              result: toMcpCallResult({
                ok: false,
                data: {},
                error: {
                  code: "safety_denied",
                  message: `Unknown sessionId "${mcpSessionId}" for MCP machine call.`,
                  retryable: false,
                },
              }),
            });
            return true;
          }
          const isOrchestrator = this.orchestratorControlSessions.has(mcpSessionId);
          const isResearch = this.researchControlSessions.has(mcpSessionId);
          const sessionApprovalMode = this.approvalModeApplied.get(mcpSessionId) ?? "onRequest";
          const sessionPolicyMode = isOrchestrator
            ? "pure-inference"
            : isResearch || sessionApprovalMode === "denyUnmatched"
              ? "read-only"
              : "workspace-write";
          const policy = mapSessionPolicyToMachinePolicy({ mode: sessionPolicyMode }, found.cwd);
          const effectivePolicy =
            !isOrchestrator && !isResearch && sessionApprovalMode === "denyUnmatched"
              ? { ...policy, allowGui: true }
              : policy;
          mcpCtx = createMcpMachineContext({
            callerId: `mcp:${mcpSessionId}`,
            sessionId: mcpSessionId,
            cwd: found.cwd,
            workspaceRoot: found.cwd,
            preAuthorized: !isOrchestrator && !isResearch && sessionApprovalMode === "allowAll",
            policy: effectivePolicy,
            ...(leaseTimeoutMs !== undefined ? { leaseTimeoutMs } : {}),
            ...(noWait !== undefined ? { noWait } : {}),
          });
        } else {
          mcpCtx = createMcpMachineContext({
            callerId: "ancilla-mcp",
            preAuthorized: this.store.getYoloSettings().enabled,
            ...(leaseTimeoutMs !== undefined ? { leaseTimeoutMs } : {}),
            ...(noWait !== undefined ? { noWait } : {}),
          });
        }

        const machineResult = await executeMachineTool(this.machineControlFor(), toolName, rawMachineArgs, mcpCtx);
        if (
          !machineResult.ok &&
          machineResult.error?.code === "unknown_tool" &&
          !resolveMachineToolAlias(toolName, argRec ?? {})
        ) {
          this.json(res, 200, {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown MCP tool: ${toolName}` },
          });
          return true;
        }
        this.json(res, 200, {
          jsonrpc: "2.0",
          id,
          result: toMcpCallResult(machineResult),
        });
        return true;
      }
      this.json(res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported MCP method: ${rpcMethod}` },
      });
      return true;
    }
    if (isAssistantPath(path)) {
      let parsedBody: Record<string, unknown> | null = null;
      const auth = this.authenticateBearer(req);
      const requireCapabilityApprovalHash =
        auth?.kind === "device" || this.isRemoteOrTunneledRequest(req, opts);
      const reply = await handleAssistant(this.assistantAccess, {
        method,
        path,
        query: url.searchParams,
        body: async () => {
          parsedBody = await this.readBody(req);
          return parsedBody;
        },
        requireCapabilityApprovalHash,
      });
      if (reply) {
        if (
          method === "PATCH" &&
          path === "/api/assistant/profile" &&
          reply.status >= 200 &&
          reply.status < 300 &&
          parsedBody !== null &&
          "model" in parsedBody
        ) {
          this.syncVoiceToAssistantModel();
        }
        this.sendAssistant(res, reply);
        return true;
      }
    }
    if (isBrowserPath(path)) {
      this.sendAssistant(res, await handleBrowser(this.browserFor(), { method, path, query: url.searchParams, body: () => this.readBody(req) }));
      return true;
    }
    if (isVoicePath(path)) {
      await this.resolveDefaultThreadProvider();
      this.sendAssistant(res, await handleVoice(this.voiceFor(), { method, path, query: url.searchParams, body: () => this.readBody(req) }));
      return true;
    }
    if (path === "/api/machine/status" || path === "/api/machine/emergency-stop" || path === "/api/machine/emergency-stop/reset" || path === "/api/machine/safety/check") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server admin session may access machine control.");
      }
      if (path === "/api/machine/status" && method === "GET") {
        const statusRes = await this.machineControlFor().getStatus();
        this.json(res, 200, {
          ok: statusRes.ok,
          ...statusRes.data,
          ...(statusRes.receipt ? { receipt: statusRes.receipt } : {}),
        });
        return true;
      }
      if (path === "/api/machine/emergency-stop" && method === "POST") {
        const body = await this.readBody(req);
        const rawReason = body["reason"];
        if (rawReason !== undefined && typeof rawReason !== "string") {
          throw new HttpError(400, "reason must be a string.");
        }
        const reason = rawReason && rawReason.trim() ? rawReason.trim() : "api_emergency_stop";
        const stopRes = await this.machineControlFor().triggerEmergencyStop(reason, { triggeredBy: "api" });
        this.json(res, 200, { ...stopRes, emergencyStopped: true });
        return true;
      }
      if (path === "/api/machine/emergency-stop/reset" && method === "POST") {
        await this.readBody(req);
        const resetRes = this.machineControlFor().resetEmergencyStop();
        this.json(res, 200, { ...resetRes, emergencyStopped: false });
        return true;
      }
      if (path === "/api/machine/safety/check" && method === "POST") {
        const body = await this.readBody(req);
        try {
          const evalRes = await this.machineControlFor().evaluateSafety(body as unknown as SafetyCheckInput);
          this.json(res, evalRes.ok ? 200 : 400, evalRes);
        } catch (err) {
          this.json(res, 500, {
            ok: false,
            verdict: "deny",
            decision: "block",
            blocked: true,
            requiresConfirmation: true,
            flagged: true,
            homoglyphDetected: false,
            fastPath: false,
            forcePrompt: true,
            layer: 0,
            riskLevel: "critical",
            riskScore: 1,
            reason: err instanceof Error ? `Safety check failed closed: ${err.message}` : "Safety check failed closed",
          });
        }
        return true;
      }
    }
    if (isCompanionPath(path)) {
      const reply = await handleCompanion(
        {
          auth: this.authenticateBearer(req),
          isServerAuthorized: this.isServerAuthorized(req, opts),
          ...(!this.options.cloudMode && !this.isRemoteOrTunneledRequest(req, opts) &&
            isLoopbackBind((req.socket.remoteAddress ?? "").replace(/^::ffff:/i, "")) ? { privateWifi: managePrivateWifi, hotspotStartup: this.hotspotStartup } : {}),
          assistant: (create) => this.assistantFor(create),
          daemonStore: this.store,
          companionStore: this.companionDevices,
          voiceService: () => this.voiceFor(),
          authorizations: () => this.authorizationsFor(),
          ensureTls: () => this.ensureCompanionTls(),
          connectivity: () => this.companionConnectivity(),
          controlTunnel: (tunnelOpts) => this.controlCompanionTunnel(tunnelOpts),
          fleet: (force) => this.companionFleet(force),
          syncFleet: () => this.syncTailnetMeshProviders(),
          ...(this.localRuntime
            ? {
                localRuntimeStatus: async (refresh) =>
                  (await this.localRuntime!.status({ refresh })) as unknown as Record<string, unknown>,
                loadLocalModel: async (loadOpts) => {
                  const handle = await this.localRuntime!.ensureModelReady(loadOpts.model, {
                    ...(loadOpts.gpuIds !== undefined ? { gpuIds: loadOpts.gpuIds } : {}),
                    ...(loadOpts.contextLength !== undefined ? { contextLength: loadOpts.contextLength } : {}),
                    ...(loadOpts.parallelSlots !== undefined ? { parallelSlots: loadOpts.parallelSlots } : {}),
                    ...(loadOpts.kvCacheType !== undefined ? { kvCacheType: loadOpts.kvCacheType } : {}),
                    ...(loadOpts.keepExisting !== undefined ? { keepExisting: loadOpts.keepExisting } : {}),
                  });
                  this.notifyLocalRuntimeChanged({ fleetInvalidated: true });
                  void this.syncTailnetMeshProviders().catch(() => undefined);
                  const status = await this.localRuntime!.status({ refresh: false });
                  return {
                    ok: true,
                    instance: handle.instance,
                    status,
                  };
                },
                unloadLocalModel: async (unloadOpts) => {
                  const beforeCount = this.localRuntime!.listInstances().length;
                  if (unloadOpts.all) {
                    await this.localRuntime!.unloadAll();
                  } else {
                    await this.localRuntime!.unloadModel(unloadOpts.instanceKey ?? unloadOpts.model ?? "");
                  }
                  const afterCount = this.localRuntime!.listInstances().length;
                  const unloaded = Math.max(0, beforeCount - afterCount);
                  this.notifyLocalRuntimeChanged({ fleetInvalidated: true });
                  void this.syncTailnetMeshProviders().catch(() => undefined);
                  const status = await this.localRuntime!.status({ refresh: false });
                  return {
                    ok: true,
                    unloaded,
                    status,
                  };
                },
              }
            : {}),
          orchestratorRuns: (limit) => this.companionOrchestratorRuns(limit),
          companionProviders: () => this.companionProvidersSummary(),
          sessionSummary: (session, cwd) => this.summary(session, cwd),
          sessionApprovals: () => this.listSessionApprovalDetails(),
          connectorApprovals: () => this.connectorState?.registry.gate.heldCards() ?? [],
          connectorProposals: () => this.connectorState?.registry.proposals() ?? [],
          offsetMinutes: () => -new Date().getTimezoneOffset(),
          emit: (event) => this.emit("ancilla", event),
          notifySessionsChange: () => this.notifySessionsChange(),
          closeDeviceStreams: (deviceId) => this.sse.closeDevice(deviceId),
        },
        { method, path, query: url.searchParams, body: () => this.readBody(req) },
      );
      if (reply) {
        this.json(res, reply.status, reply.body);
        return true;
      }
    }
    if (isLocalRuntimePath(path)) {
      if (this.options.cloudMode || !this.localRuntime) {
        throw new HttpError(403, "Built-in local inference runtime is unavailable in this mode.");
      }
      const reply = await handleLocalRuntimeRoute(
        this.localRuntime,
        {
          method,
          path,
          query: url.searchParams,
          headers: req.headers,
          remoteAddress: req.socket?.remoteAddress,
          body: () => this.readBody(req),
        },
        {
          isServerAuthorized: this.isServerAuthorized(req, opts),
          onCatalogChanged: async () => {
            this.notifyLocalRuntimeChanged({ fleetInvalidated: true });
            await this.syncTailnetMeshProviders().catch(() => undefined);
          },
        },
      );
      if (reply) {
        this.json(res, reply.status, reply.body);
        return true;
      }
    }
    if (isMeshPath(path)) {
      if (this.options.cloudMode) {
        throw new HttpError(403, "Mesh endpoints are disabled in cloud mode.");
      }
      const listenAddr = this.server.address();
      const localPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : this.options.port;
      const tunnel = this.companionTunnel.snapshot();
      const remotePeerOrigins: string[] = [];
      for (const acct of this.store.listProviderAccounts("api")) {
        const base = acct.apiBaseUrl?.trim().replace(/\/+$/, "");
        if (base && acct.id.startsWith("api-mesh-") && acct.id !== "api-mesh-local" && /\/api\/mesh\/v1$/i.test(base)) {
          remotePeerOrigins.push(base.replace(/\/api\/mesh\/v1$/i, ""));
        }
      }
      return handleMeshRequest(req, res, path, {
        version: ANCILLA_VERSION,
        localPort,
        ...(tunnel.remoteUrl ? { currentRemoteUrl: tunnel.remoteUrl } : {}),
        ...(remotePeerOrigins.length > 0 ? { remotePeerOrigins } : {}),
        backendConfig: () => readMeshBackendConfig(this.options.dataDir),
        ...(this.localRuntime ? { localRuntime: this.localRuntime } : {}),
        verifier: this.tailscaleIdentity,
        cache: this.meshCache,
        onLocalRuntimeChanged: () => {
          this.notifyLocalRuntimeChanged({ fleetInvalidated: true });
        },
      });
    }
    if (path === "/api/research" || path.startsWith("/api/research/") || path === "/api/research-settings") {
      if (await this.routeResearch(method, path, url, req, res)) {
        return true;
      }
    }
    if (path === "/api/orchestrator" || path.startsWith("/api/orchestrator/")) {
      if (await this.routeOrchestrator(method, path, url, req, res)) {
        return true;
      }
    }

    if (path === "/api/title-settings" && method === "PATCH") {
      const patchData = await this.readBody(req);
      const titlePatch: { enabled?: boolean; modelId?: string | null } = {};
      if ("enabled" in patchData) {
        if (typeof patchData["enabled"] !== "boolean") {
          const boolErr = "enabled must be a boolean.";
          throw new HttpError(400, boolErr);
        }
        titlePatch.enabled = patchData["enabled"];
      }
      if ("modelId" in patchData) {
        const targetModelId = patchData["modelId"];
        if (
          targetModelId !== null &&
          (typeof targetModelId !== "string" || targetModelId.trim().length === 0 || targetModelId.length > 200)
        ) {
          const modelIdErr = "modelId must be null or a non-empty string.";
          throw new HttpError(400, modelIdErr);
        }
        titlePatch.modelId = targetModelId === null ? null : (targetModelId as string).trim();
      }
      const previouslyEnabled = this.store.getTitleSettings().enabled;
      const updatedSettings = this.store.setTitleSettings(titlePatch);
      if (!previouslyEnabled && updatedSettings.enabled) {
        for (const queuedSessionId of this.titleUpgradePending) {
          this.queueTitle(queuedSessionId);
        }
      }
      this.json(res, 200, updatedSettings);
      return (true);
    }

    if (path === "/api/sandbox-settings" && method === "GET") {
      const sandboxConfig = this.store.getSandboxSettings();
      this.json(res, 200, sandboxConfig);
      return (true);
    }

    if (path === "/api/sandbox-settings" && method === "PATCH") {
      const sandboxPatch = await this.readBody(req);
      const updateData: { disabled?: boolean } = {};
      if ("disabled" in sandboxPatch) {
        if (typeof sandboxPatch["disabled"] !== "boolean") {
          const disabledErr = "disabled must be a boolean.";
          throw new HttpError(400, disabledErr);
        }
        updateData.disabled = sandboxPatch["disabled"];
      }
      const previouslyDisabled = this.store.getSandboxSettings().disabled;
      const updatedSettings = this.store.setSandboxSettings(updateData);
      if (previouslyDisabled !== updatedSettings.disabled) {
        const restartOp = this.restartChain.then(() => this.restartHosts());
        this.restartChain = restartOp.catch(() => undefined);
      }
      this.json(res, 200, updatedSettings);
      return (true);
    }

    if (path === "/api/yolo-settings" && method === "GET") {
      const yoloConfig = this.store.getYoloSettings();
      this.json(res, 200, yoloConfig);
      return (true);
    }

    if (path === "/api/yolo-settings" && method === "PATCH") {
      const yoloPatch = await this.readBody(req);
      const updateData: { enabled?: boolean } = {};
      if ("enabled" in yoloPatch) {
        if (typeof yoloPatch["enabled"] !== "boolean") {
          const enabledErr = "enabled must be a boolean.";
          throw new HttpError(400, enabledErr);
        }
        updateData.enabled = yoloPatch["enabled"];
      }
      const previouslyEnabled = this.store.getYoloSettings().enabled;
      const updatedSettings = this.store.setYoloSettings(updateData);
      if (previouslyEnabled !== updatedSettings.enabled) {
        const restartOp = this.restartChain.then(() => this.restartHosts());
        this.restartChain = restartOp.catch(() => undefined);
      }
      this.json(res, 200, updatedSettings);
      return (true);
    }

    if (method === "POST" && path === "/api/hosts/restart") {
      const busyWarningMessage =
        "A turn, approval, research run, compaction, fork or provider host start is still open. Let it finish or stop it, then restart hosts.";
      if (this.anythingRunning()) {
        throw new HttpError(409, busyWarningMessage);
      }
      let wasRefused = false;
      const restartOp = this.restartChain.then(async () => {
        if (this.anythingRunning()) {
          wasRefused = true;
          return;
        }
        await this.restartHosts((providerName) => `The ${providerName} host restarted to read a fresh model list.`);
      });
      this.restartChain = restartOp.catch(() => undefined);
      await restartOp;
      if (wasRefused) {
        throw new HttpError(409, busyWarningMessage);
      }
      this.json(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && path === "/api/providers/discover") {
      if (!this.isServerAuthorized(req, opts)) {
        throw new HttpError(403, "Only an authenticated server session may scan local and tailnet model servers.");
      }
      const listenAddr = this.server.address();
      const localPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : this.options.port;
      const tunnel = this.companionTunnel.snapshot();
      const { backendApiKeys } = readMeshBackendConfig(this.options.dataDir);
      const localRuntimeServer = this.localRuntime ? await this.localRuntime.asFleetModelServer() : null;
      this.json(
        res,
        200,
        await discoverProvidersSnapshot({
          localPort,
          ...(tunnel.remoteUrl ? { currentRemoteUrl: tunnel.remoteUrl } : {}),
          exec: this.toFleetExec(),
          backendApiKeys,
          localRuntimeServer,
          skipFallbackOnMeshTimeout: true,
          timeoutMs: 900,
          remoteTimeoutMs: 1_400,
        }),
      );
      return true;
    }
    if (method === "GET" && path === "/api/providers") {
      const refreshRaw = url.searchParams.get("refresh");
      const refresh = refreshRaw === "true" || refreshRaw === "1";
      if (refresh && !this.options.cloudMode && this.options.dataDir !== ":memory:") {
        void this.syncTailnetMeshProviders().catch(() => undefined);
      }
      this.json(res, 200, await this.listProvidersView(refresh));
      return true;
    }
    if (method === "POST" && path === "/api/providers/accounts") {
      const body = await this.readBody(req);
      const account = await this.createOrUpdateProviderAccount(null, body);
      this.json(res, 200, { account });
      return true;
    }
    const providerAccountMatch = /^\/api\/providers\/accounts\/([^/]+)$/.exec(path);
    if (providerAccountMatch) {
      const accountId = this.segment(providerAccountMatch[1] as string);
      if (method === "PATCH") {
        const body = await this.readBody(req);
        const account = await this.createOrUpdateProviderAccount(accountId, body);
        this.json(res, 200, { account });
        return true;
      }
      if (method === "DELETE") {
        await this.removeProviderAccount(accountId);
        this.json(res, 200, { ok: true });
        return true;
      }
    }
    const providerLoginCodeMatch = /^\/api\/providers\/([^/]+)\/login\/code$/.exec(path);
    if (providerLoginCodeMatch && method === "POST") {
      const rawProvider = this.segment(providerLoginCodeMatch[1] as string);
      if (!isProviderId(rawProvider) || rawProvider === "muse" || rawProvider === "api") {
        throw new HttpError(400, "Unsupported providerId for authorization code submission.");
      }
      const body = await this.readBody(req);
      const loginId = str(body["loginId"]);
      const rawCode = str(body["code"]);
      const accountId = str(body["accountId"]) ?? (url.searchParams.get("accountId") || null);
      if (!loginId || !rawCode) {
        throw new HttpError(400, "loginId and code are required.");
      }
      const cleanCode = rawCode.trim().replace(/[\r\n]+/g, "");
      if (!cleanCode || cleanCode.length > 2048) {
        throw new HttpError(400, "Invalid authorization code.");
      }
      const key = `provider:${rawProvider}:${accountId ?? ""}`;
      const attempt = this.loginAttempts.get(key);
      if (!attempt || attempt.loginId !== loginId || attempt.status !== "waiting") {
        throw new HttpError(409, "Sign-in session is no longer active. Start sign-in again for a fresh link.");
      }
      const child = this.loginChildren.get(key);
      if (!child?.stdin || child.stdin.destroyed) {
        throw new HttpError(409, "CLI sign-in process is not accepting input. Start sign-in again.");
      }
      attempt.message = undefined;
      const outcomePromise = new Promise<void>((resolveWait) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(waitTimer);
          resolveWait();
        };
        const waitTimer = setTimeout(finish, 8_000);
        waitTimer.unref?.();
        attempt.waiters = [...(attempt.waiters ?? []), finish];
      });
      await new Promise<void>((resolveWrite, rejectWrite) => {
        child.stdin!.write(`${cleanCode}\n`, "utf8", (err) => (err ? rejectWrite(err) : resolveWrite()));
      }).catch(() => {
        throw new HttpError(409, "Could not send authorization code to CLI sign-in process.");
      });
      await outcomePromise;
      this.json(res, 200, {
        status: attempt.status,
        ...(attempt.url !== undefined ? { url: attempt.url } : {}),
        ...(attempt.code !== undefined ? { code: attempt.code } : {}),
        ...(attempt.needsCodeInput !== undefined ? { needsCodeInput: attempt.needsCodeInput } : {}),
        ...(attempt.canSwitchToCodeFlow !== undefined ? { canSwitchToCodeFlow: attempt.canSwitchToCodeFlow } : {}),
        ...(attempt.terminalCommand !== undefined ? { terminalCommand: attempt.terminalCommand } : {}),
        ...(attempt.message ? { message: attempt.message } : {}),
      });
      return true;
    }
    const providerLoginMatch = /^\/api\/providers\/([^/]+)\/login$/.exec(path);
    if (providerLoginMatch) {
      const rawProvider = this.segment(providerLoginMatch[1] as string);
      if (!isProviderId(rawProvider)) {
        throw new HttpError(400, "Unknown providerId.");
      }
      if (rawProvider === "muse") {
        const body = method === "POST" ? await this.readBody(req) : {};
        const id = str(body["accountId"]) ?? url.searchParams.get("accountId") ?? null;
        const key = id ?? "";
        if (method === "GET" || method === "DELETE") {
          const attempt = this.loginAttempts.get(key);
          const matches = attempt && attempt.loginId === url.searchParams.get("loginId");
          if (method === "DELETE") {
            if (matches && (attempt.status === "waiting" || attempt.status === "preparing")) {
              attempt.status = "error";
              attempt.message = "Sign-in was cancelled. Start again for a new code.";
              attempt.abortPrepare?.abort();
              this.loginChildren.get(key)?.kill();
            }
            this.json(res, 200, { ok: true });
          } else {
            this.json(res, 200, matches ? { status: attempt.status, ...(attempt.message ? { message: attempt.message } : {}) } : { status: "idle" });
          }
          return true;
        }
        if (method === "POST") {
          const generation = (this.loginStartGenerations.get(key) ?? 0) + 1;
          this.loginStartGenerations.set(key, generation);
          let profile: Profile | null = null;
          if (id !== null) {
            try { profile = await this.profiles.getProfile(id); }
            catch (error) { throw this.accountError(error); }
          }
          this.json(res, 200, await this.runLogin(key, profile, generation));
          return true;
        }
      } else {
        const accountIdParam = url.searchParams.get("accountId") || null;
        if (method === "GET" || method === "DELETE") {
          const key = `provider:${rawProvider}:${accountIdParam ?? ""}`;
          const attempt = this.loginAttempts.get(key);
          const matches = attempt && attempt.loginId === url.searchParams.get("loginId");
          if (method === "DELETE") {
            if (matches && (attempt.status === "waiting" || attempt.status === "preparing")) {
              attempt.status = "error";
              attempt.message = "Sign-in was cancelled.";
              attempt.abortPrepare?.abort();
              this.loginChildren.get(key)?.kill();
            }
            this.json(res, 200, { ok: true });
          } else {
            this.json(
              res,
              200,
              matches
                ? {
                    status: attempt.status,
                    ...(attempt.url !== undefined ? { url: attempt.url } : {}),
                    ...(attempt.code !== undefined ? { code: attempt.code } : {}),
                    ...(attempt.needsCodeInput !== undefined ? { needsCodeInput: attempt.needsCodeInput } : {}),
                    ...(attempt.canSwitchToCodeFlow !== undefined ? { canSwitchToCodeFlow: attempt.canSwitchToCodeFlow } : {}),
                    ...(attempt.terminalCommand !== undefined ? { terminalCommand: attempt.terminalCommand } : {}),
                    ...(attempt.message ? { message: attempt.message } : {}),
                  }
                : { status: "idle" },
            );
          }
          return true;
        }
        if (method === "POST") {
          const body = await this.readBody(req);
          const accountId = str(body["accountId"]) ?? accountIdParam;
          const codeFlow = body["codeFlow"] === true;
          const remoteClient = this.isRemoteClientRequest(req);
          const key = `provider:${rawProvider}:${accountId ?? ""}`;
          const generation = (this.loginStartGenerations.get(key) ?? 0) + 1;
          this.loginStartGenerations.set(key, generation);
          this.json(res, 200, await this.runProviderLogin(rawProvider, accountId, generation, { codeFlow, remoteClient }));
          return true;
        }
      }
    }

    if (path === "/api/accounts" && method === "GET") {
      const activeAccountList = await this.accountList();
      this.json(res, 200, { accounts: activeAccountList });
      return (true);
    }

    if (path === "/api/accounts" && method === "POST") {
      const accountBody = await this.readBody(req);
      const targetAccountId = str(accountBody["id"]);
      if (!targetAccountId) {
        const idErr = "id is required.";
        throw new HttpError(400, idErr);
      }
      const optionalAccountName = str(accountBody["name"]);
      const shouldSeed = accountBody["seedFromDefault"] === true;
      try {
        const createdProfile = await this.profiles.createProfile(targetAccountId, {
          ...(optionalAccountName ? { name: optionalAccountName } : {}),
          seedFromDefault: shouldSeed,
        });
        this.json(res, 200, { account: { id: createdProfile.id, name: createdProfile.name } });
      } catch (profileErr) {
        throw this.accountError(profileErr);
      }
      return (true);
    }

    const accountLoginMatch = /^\/api\/accounts\/([^/]+)\/login$/.exec(path);
    if (path === "/api/login" || accountLoginMatch) {
      const id = accountLoginMatch ? this.segment(accountLoginMatch[1] as string) : null;
      const key = id ?? "";
      if (method === "GET" || method === "DELETE") {
        const attempt = this.loginAttempts.get(key);
        const matches = attempt && attempt.loginId === url.searchParams.get("loginId");
        if (method === "DELETE") {
          // Closing an older window must not cancel a newer sign-in for the same account.
          if (matches && attempt.status === "waiting") {
            attempt.status = "error";
            attempt.message = "Sign-in was cancelled. Start again for a new code.";
            this.loginChildren.get(key)?.kill();
          }
          this.json(res, 200, { ok: true });
        } else {
          this.json(res, 200, matches ? { status: attempt.status, ...(attempt.message ? { message: attempt.message } : {}) } : { status: "idle" });
        }
        return true;
      }
      if (method === "POST") {
        const generation = (this.loginStartGenerations.get(key) ?? 0) + 1;
        this.loginStartGenerations.set(key, generation);
        let profile: Profile | null = null;
        if (id !== null) {
          try { profile = await this.profiles.getProfile(id); }
          catch (error) { throw this.accountError(error); }
        }
        this.json(res, 200, await this.runLogin(key, profile, generation));
        return true;
      }
    }

    if (path.startsWith("/api/accounts/") && method === "PATCH") {
      const targetAccountId = this.segment(path.slice("/api/accounts/".length));
      const renameBody = await this.readBody(req);
      const updatedName = str(renameBody["name"]);
      if (!updatedName) {
        const nameErr = "name is required.";
        throw new HttpError(400, nameErr);
      }
      try {
        await this.profiles.renameProfile(targetAccountId, updatedName);
      } catch (renameErr) {
        throw this.accountError(renameErr);
      }
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path.startsWith("/api/accounts/") && method === "DELETE") {
      const targetAccountId = this.segment(path.slice("/api/accounts/".length));
      try {
        await this.profiles.removeProfile(targetAccountId);
        this.store.clearDefaultAccount(targetAccountId);
        this.removedQuotaAccounts.add(targetAccountId);
        this.quotaAccountGenerations.set(
          targetAccountId,
          (this.quotaAccountGenerations.get(targetAccountId) ?? 0) + 1,
        );
        this.planUsageReadRevision += 1;
        this.forgetQuota(targetAccountId);
      } catch (removeErr) {
        throw this.accountError(removeErr);
      }
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/accounts/health" && method === "GET") {
      const diagnosticFindings = await this.profiles.doctor();
      const hasInheritedMetaKey =
        diagnosticFindings.some((finding) => finding.code === "meta_api_key_inherited") ||
        ((await this.museRuntime()) === "wsl" && Boolean(this.options.wslEnv?.["META_API_KEY"]));
      const defaultLogin = await this.defaultLoginIdentity();
      this.json(res, 200, {
        metaApiKeyInherited: hasInheritedMetaKey,
        defaultLogin,
      });
      return (true);
    }

    if (path === "/api/settings/thread-provider" && (method === "GET" || method === "PATCH")) {
      if (method === "PATCH") {
        const body = await this.readBody(req);
        const provider = body["providerId"];
        const account = body["accountId"];
        if (!isProviderId(provider) || (account !== null && typeof account !== "string")) {
          throw new HttpError(400, "Choose a provider and account.");
        }
        await this.validateProviderAccount(provider, account);
        this.store.transaction(() => {
          this.store.upsertProject("");
          this.store.setDefaultProvider("", provider, account);
        });
        this.resolvedAutoProvider = null;
        this.notifySessionsChange();
        this.json(res, 200, this.store.threadProvider());
        return true;
      }
      this.json(res, 200, await this.resolveDefaultThreadProvider());
      return true;
    }

    if (path === "/api/projects/default-account" && method === "PATCH") {
      const defaultAccountBody = await this.readBody(req);
      const projectCwd = str(defaultAccountBody["cwd"]);
      if (!projectCwd) {
        const cwdErr = "cwd is required.";
        throw new HttpError(400, cwdErr);
      }
      const rawAccount = defaultAccountBody["accountId"];
      if (rawAccount !== undefined && rawAccount !== null && typeof rawAccount !== "string") {
        const accErr = "accountId must be a string or null.";
        throw new HttpError(400, accErr);
      }
      const rawProvider = defaultAccountBody["providerId"];
      if (rawProvider !== undefined && rawProvider !== null && !isProviderId(rawProvider)) {
        const provErr = "Unknown providerId.";
        throw new HttpError(400, provErr);
      }
      const normalizedPath = normalizeCwd(projectCwd);
      const parsedAccountId = typeof rawAccount === "string" && rawAccount.length > 0 ? rawAccount : null;
      if (!normalizedPath) throw new HttpError(400, "cwd is required.");
      this.assertWorkspaceAllowed(normalizedPath);
      await this.resolveDefaultThreadProvider();
      if (defaultAccountBody["inherit"] === true) {
        this.store.inheritThreadProvider(normalizedPath);
      } else {
        const previous = this.threadProvider(normalizedPath);
        const provider = rawProvider ?? previous.providerId;
        const account = rawAccount === undefined && provider === previous.providerId ? previous.accountId : parsedAccountId;
        await this.validateProviderAccount(provider, account);
        this.store.upsertProject(normalizedPath);
        this.store.setDefaultProvider(
          normalizedPath,
          provider,
          account,
        );
      }
      this.notifySessionsChange();
      const refreshedProject = this.store.getProject(normalizedPath);
      const effectiveProvider = refreshedProject
        ? (refreshedProject.inheritsThreadProvider ? this.threadProvider(null) : { providerId: refreshedProject.defaultProviderId, accountId: refreshedProject.defaultAccountId })
        : this.threadProvider(null);
      this.json(res, 200, {
        defaultProviderId: effectiveProvider.providerId,
        defaultAccountId: refreshedProject ? effectiveProvider.accountId : parsedAccountId,
      });
      return (true);
    }

    if (path === "/api/usage" && method === "GET") {
      const parsedDays = Number.parseInt(url.searchParams.get("days") ?? "30", 10);
      const validDays = Number.isFinite(parsedDays) ? Math.min(365, Math.max(1, parsedDays)) : 30;
      const reportData = this.usageReport(validDays, url.searchParams.get("tz"));
      this.json(res, 200, reportData);
      return (true);
    }

    const attachmentUrlMatch = path.match(/^\/api\/attachments\/([A-Za-z0-9-]{1,64})$/);
    if (attachmentUrlMatch && method === "GET") {
      const attachmentIdentifier = attachmentUrlMatch[1] as string;
      const storedAttachment = this.store.readAttachment(attachmentIdentifier);
      if (!storedAttachment) {
        const noAttachmentErr = "No such attachment.";
        throw new HttpError(404, noAttachmentErr);
      }
      res.writeHead(200, attachmentHeaders(storedAttachment.record, storedAttachment.bytes.length));
      res.end(Buffer.from(storedAttachment.bytes));
      return (true);
    }

    if (path === "/api/turns" && method === "POST") {
      const turnRequestBody = await this.readBody(req);
      const targetSessionId = str(turnRequestBody["sessionId"]);
      const messageText = str(turnRequestBody["text"]) ?? "";
      const rawAttachmentList = Array.isArray(turnRequestBody["attachments"])
        ? turnRequestBody["attachments"]
        : [];

      if (!targetSessionId || (!messageText && rawAttachmentList.length === 0)) {
        const requiredParamsErr = "sessionId and either text or an attachment are required.";
        throw new HttpError(400, requiredParamsErr);
      }

      const busyPolicy = turnRequestBody["ifBusy"];
      if (busyPolicy !== undefined && busyPolicy !== null && !isIfBusy(busyPolicy)) {
        const unknownBusyErr = "Unknown ifBusy.";
        throw new HttpError(400, unknownBusyErr);
      }

      const effortSetting = turnRequestBody["reasoningEffort"];
      if (effortSetting !== undefined && !isReasoningEffortOrNull(effortSetting)) {
        const unknownEffortErr = "Unknown reasoningEffort.";
        throw new HttpError(400, unknownEffortErr);
      }

      const hostSessionHandle = await this.hostForSession(targetSessionId);
      const sessionManagerInstance = hostSessionHandle.manager;

      if (effortSetting !== undefined) {
        await this.applyEffort(sessionManagerInstance, targetSessionId, effortSetting);
      }

      const sessionWorkspaceCwd = this.store.findSession(targetSessionId)?.cwd ?? "";
      const attachmentPayload = await this.prepareAttachments(
        targetSessionId,
        sessionWorkspaceCwd,
        rawAttachmentList,
      );

      const typedDisplayText = str(turnRequestBody["displayText"]) ?? messageText;
      const assistantService = typedDisplayText ? this.assistantFor(false) : null;
      const turnMemoryData = assistantService
        ? await assistantService.prepareTurnAsync({
            sessionId: targetSessionId,
            text: typedDisplayText,
            ...this.assistantScope(targetSessionId),
          })
        : null;

      const finalPromptText = turnMemoryData?.prefix
        ? `${turnMemoryData.prefix}\n\n${attachmentPayload.prompt(messageText)}`
        : attachmentPayload.prompt(messageText);

      this.wake(targetSessionId);
      const liveSessionState = this.liveFor(targetSessionId);
      const dispatchActivityRevision = ++liveSessionState.activityRevision;

      const turnOptions = {
        displayText: str(turnRequestBody["displayText"]) ?? (turnMemoryData?.prefix ? messageText : undefined),
        ifBusy: typeof busyPolicy === "string" ? busyPolicy : undefined,
        reasoningEffort: effortSetting !== undefined ? effortSetting : undefined,
        images: attachmentPayload.images,
      };
      let turnAck: Awaited<ReturnType<SessionManager["sendTurn"]>>;
      try {
        turnAck = await sessionManagerInstance.sendTurn(targetSessionId, finalPromptText, turnOptions);
      } catch (sendErr) {
        if (errorInfo(sendErr).kind !== "sessionNotLoaded") {
          throw sendErr;
        }
        const resumed = asRecord(await sessionManagerInstance.resumeSession(targetSessionId, true));
        const chosenModel = this.store.getSession(targetSessionId)?.chosenModelId ?? null;
        await this.restoreChosenModel(
          sessionManagerInstance,
          targetSessionId,
          chosenModel,
          asRecord(resumed?.["session"]),
        );
        turnAck = await sessionManagerInstance.sendTurn(targetSessionId, finalPromptText, turnOptions);
      }

      attachmentPayload.accepted();
      const savedAttachmentViews: Record<string, unknown>[] = [];
      this.afterTurnAccepted(targetSessionId, hostSessionHandle, turnAck, liveSessionState, dispatchActivityRevision);

      attachmentPayload.files.forEach((attachmentFile, indexOrder) => {
        try {
          const savedRow = this.store.addAttachment({
            id: randomUUID(),
            sessionId: targetSessionId,
            turnId: turnAck.turnId,
            ord: indexOrder,
            name: attachmentFile.name,
            mediaType: attachmentFile.mediaType,
            kind: attachmentFile.kind,
            width: attachmentFile.width,
            height: attachmentFile.height,
            bytes: attachmentFile.bytes,
          });
          savedAttachmentViews.push(this.attachmentView(savedRow));
        } catch (attachErr) {
          this.log(
            `turn ${turnAck.turnId ?? "?"} of ${targetSessionId} was accepted, but ${attachmentFile.name} could not be kept with it: ${errorInfo(attachErr).message}`,
          );
        }
      });

      try {
        this.store.updateSession(targetSessionId, { activityAt: nowIso() });
      } catch (updateErr) {
        this.log(
          `turn ${turnAck.turnId ?? "?"} of ${targetSessionId} was accepted, but the thread's activity could not be saved: ${errorInfo(updateErr).message}`,
        );
      }

      this.json(res, 200, {
        turnId: turnAck.turnId,
        status: turnAck.status,
        disposition: turnAck.disposition,
        attachments: savedAttachmentViews,
      });
      return (true);
    }

    const turnActionMatch = path.match(/^\/api\/turns\/(steer|interrupt|cancel|unqueue)$/);
    if (turnActionMatch && method === "POST") {
      const requestedAction = turnActionMatch[1] as string;
      const turnActionBody = await this.readBody(req);
      const targetSessionId = str(turnActionBody["sessionId"]);
      const targetTurnId = str(turnActionBody["turnId"]);
      if (!targetSessionId) {
        const missingSessionErr = "sessionId is required.";
        throw new HttpError(400, missingSessionErr);
      }
      const sessionManagerInstance = await this.managerForSession(targetSessionId);

      if (requestedAction === "steer") {
        const steerPromptText = str(turnActionBody["text"]);
        if (!targetTurnId || !steerPromptText) {
          const steerErr = "turnId and text are required to steer.";
          throw new HttpError(400, steerErr);
        }
        await sessionManagerInstance.steerTurn(targetSessionId, targetTurnId, steerPromptText);
        this.assistantFor(false)?.noteMessage({
          sessionId: targetSessionId,
          text: steerPromptText,
          ...this.assistantScope(targetSessionId),
        });
      } else if (requestedAction === "interrupt") {
        await sessionManagerInstance.interruptTurn(
          targetSessionId,
          targetTurnId ?? undefined,
          turnActionBody["retract"] === true,
        );
      } else if (requestedAction === "cancel") {
        if (!targetTurnId) {
          const cancelTurnErr = "turnId is required.";
          throw new HttpError(400, cancelTurnErr);
        }
        await sessionManagerInstance.cancelTurn(targetSessionId, targetTurnId);
      } else {
        if (!targetTurnId) {
          const unqueueTurnErr = "turnId is required.";
          throw new HttpError(400, unqueueTurnErr);
        }
        await sessionManagerInstance.unqueueTurn(targetSessionId, targetTurnId);
      }
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/approvals/decide" && method === "POST") {
      const approvalDecisionBody = await this.readBody(req);
      const targetSessionId = str(approvalDecisionBody["sessionId"]);
      const targetApprovalId = str(approvalDecisionBody["approvalId"]);
      const targetChoiceId = str(approvalDecisionBody["choiceId"]);
      if (!targetSessionId || !targetApprovalId || !targetChoiceId || !("requirementId" in approvalDecisionBody)) {
        const missingApprovalFields = "sessionId, approvalId, requirementId and choiceId are required.";
        throw new HttpError(400, missingApprovalFields);
      }
      const sessionManagerInstance = await this.managerForSession(targetSessionId);
      await sessionManagerInstance.decideApproval({
        sessionId: targetSessionId,
        approvalId: targetApprovalId,
        requirementId: approvalDecisionBody["requirementId"],
        choiceId: targetChoiceId,
        feedback: str(approvalDecisionBody["feedback"]),
      });
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/models" && method === "GET") {
      const targetSessionParam = url.searchParams.get("sessionId") ?? undefined;
      const accountId = url.searchParams.get("accountId") || null;
      const providerParam = url.searchParams.get("providerId");
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      if (providerParam !== null && providerParam !== "" && !isProviderId(providerParam)) {
        const unknownProvErr = "Unknown providerId.";
        throw new HttpError(400, unknownProvErr);
      }
      if (targetSessionParam) {
        const host = await this.hostForSession(targetSessionParam);
        if (refresh && host.handle instanceof ApiAgentHost) {
          host.handle.clearModelCache();
        }
        const listed = await this.listHostModels(host, targetSessionParam);
        if (refresh && asRecord(listed)?.["source"] === "bundledCatalog") {
          const sess = this.store.findSession(targetSessionParam)?.session;
          const sessProvider = this.normalizeProviderId(sess?.providerId);
          const sessAccount = sess?.accountId ?? null;
          try {
            const fresh = await this.oneShotListModels(sessProvider, sessAccount);
            const freshRec = asRecord(fresh.models);
            const freshList = Array.isArray(freshRec?.["models"]) ? freshRec["models"] : null;
            if (freshRec?.["source"] !== "bundledCatalog" || (freshList && freshList.length > 0)) {
              this.json(res, 200, fresh);
              return (true);
            }
          } catch {
            // Keep the session host's response if spawning a fresh probe host fails.
          }
        }
        this.json(res, 200, { models: listed, hostVersion: host.serverVersion });
        return (true);
      }
      const fallbackProvider = !providerParam && !accountId ? await this.resolveDefaultThreadProvider() : null;
      const providerId: ProviderId = providerParam ? providerParam : (fallbackProvider?.providerId ?? "muse");
      const effectiveAccountId = providerParam || accountId ? accountId : (fallbackProvider?.accountId ?? null);
      const catalogReply = await this.resolveLiveModelCatalog(providerId, effectiveAccountId, refresh);
      this.json(res, 200, catalogReply);
      return (true);
    }

    const inputControlMatch = path.match(/^\/api\/user-input\/(answer|cancel|clarify)$/);
    if (inputControlMatch && method === "POST") {
      const requestedAction = inputControlMatch[1] as string;
      const inputRequestBody = await this.readBody(req);
      const targetSessionId = str(inputRequestBody["sessionId"]);
      const targetUserInputId = str(inputRequestBody["userInputId"]);
      if (!targetSessionId || !targetUserInputId) {
        const missingInputIds = "sessionId and userInputId are required.";
        throw new HttpError(400, missingInputIds);
      }
      const sessionManagerInstance = await this.managerForSession(targetSessionId);

      if (requestedAction === "answer") {
        const userProvidedAnswers = inputRequestBody["answers"];
        if (!Array.isArray(userProvidedAnswers)) {
          const answersRequired = "answers are required.";
          throw new HttpError(400, answersRequired);
        }
        await sessionManagerInstance.answerUserInput(targetSessionId, targetUserInputId, userProvidedAnswers as never);
      } else if (requestedAction === "cancel") {
        await sessionManagerInstance.cancelUserInput(
          targetSessionId,
          targetUserInputId,
          str(inputRequestBody["reason"]) ?? undefined,
        );
      } else {
        const clarificationContent = str(inputRequestBody["content"]);
        if (!clarificationContent) {
          const contentRequired = "content is required.";
          throw new HttpError(400, contentRequired);
        }
        await sessionManagerInstance.clarifyUserInput(targetSessionId, targetUserInputId, clarificationContent);
      }
      this.json(res, 200, { ok: true as const });
      return (true);
    }

    if (path === "/api/open" && method === "POST") {
      if (this.options.cloudMode) {
        throw new HttpError(403, "Local OS file/editor opener is disabled in cloud mode.");
      }
      const openRequestBody = await this.readBody(req);
      const projectCwd = str(openRequestBody["cwd"]);
      if (!projectCwd || !this.store.getProject(projectCwd)) {
        const unknownProjectErr = "Unknown project folder.";
        throw new HttpError(404, unknownProjectErr);
      }
      const openTargetKind: OpenTarget = openRequestBody["target"] === "editor" ? "editor" : "files";
      const localProjectRoot = await this.localRootFor(projectCwd);
      const relativeFilePath = str(openRequestBody["path"]);
      if (relativeFilePath) {
        const { abs: resolvedAbsoluteFilePath } = await resolveInRoot(localProjectRoot, relativeFilePath, projectCwd);
        await this.opener(resolvedAbsoluteFilePath, "files");
      } else {
        await this.opener(localProjectRoot, openTargetKind);
      }
      this.json(res, 200, { ok: true as const });
      return (true);
    }
    return (false);
  }
  private async museStorageOptions(accountId: string | null): Promise<MuseStorageOptions> {
    let profileEnv: Record<string, string> = {};
    if (accountId) {
      try { profileEnv = this.profiles.envFor(await this.profiles.getProfile(accountId)); }
      catch (error) { throw this.accountError(error); }
    }
    return {
      // Simulated platforms in consumers/tests cannot perform Linux inode checks on another OS.
      platform: process.platform === "linux" ? this.options.platform : process.platform,
      home: this.options.home,
      env: { ...process.env, HOME: this.options.home, ...profileEnv },
    };
  }

  private async ensureLinuxMuseStorage(accountId: string | null): Promise<void> {
    if (this.options.platform !== "linux" || process.platform !== "linux") return;
    const diagnosis = await ensureMuseStorage(await this.museStorageOptions(accountId));
    if (diagnosis.repaired) this.log(`Prepared Muse storage permissions for ${accountId ? `account ${accountId}` : "the default login"}.`);
  }

  private async linuxSetup(accountId: string | null, repaired?: MuseStorageDiagnosis): Promise<Record<string, unknown>> {
    const supported = this.options.platform === "linux";
    const diagnosis = repaired ?? await inspectMuseStorage(await this.museStorageOptions(accountId));
    const snapshot = this.linuxInstaller.snapshot();
    const environment = await this.environment(snapshot.status === "installed" && !this.envCache?.value.museFound);
    const installation = snapshot.status === "idle" && environment.museFound
      ? { ...snapshot, status: "installed", phase: "complete", message: "Muse Code is already installed. Ancilla uses your existing installation." }
      : snapshot;
    return {
      supported,
      installation,
      museFound: environment.museFound,
      storage: {
        status: diagnosis.status === "not-applicable" ? "ready"
          : diagnosis.issues.some((issue) => issue.code === "missing-root") ? "missing" : diagnosis.status,
        path: diagnosis.root ?? "",
        message: diagnosis.issues.length > 0 ? diagnosis.issues.map((issue) => issue.message).join(" ")
          : diagnosis.repaired ? "Muse storage is ready. Your login and thread history were preserved."
          : "Muse storage is ready for your threads.",
      },
    };
  }

  private async environment(forceRefresh: boolean): Promise<EnvView> {
    if (!forceRefresh && this.envCache !== null && Date.now() - this.envCache.at < ENV_CACHE_MS) {
      return (this.envCache.value);
    }
    const envRuntimeHint = this.runtimeHint();
    const configuredPath = this.options.musePath ?? null;
    const wslProcessEnv = this.wslEnvFor();
    const probeOutcome = await probeEnvironment(this.options.exec, this.options.platform, {
      preference: envRuntimeHint === "native" || envRuntimeHint === "wsl" ? envRuntimeHint : this.options.runtime,
      ...(this.options.findNativeMuse ? { findNative: this.options.findNativeMuse } : {}),
      ...(this.options.distro ? { distro: this.options.distro } : {}),
      musePath: configuredPath,
      ...(wslProcessEnv ? { env: wslProcessEnv } : {}),
    });

    if (!envRuntimeHint) {
      this.runtimeKnown = probeOutcome.runtime;
    }
    if (probeOutcome.museDistro) {
      this.distroKnown = probeOutcome.museDistro;
    }
    if (probeOutcome.runtime === "native" && probeOutcome.native && !this.options.findNativeMuse) {
      refreshNativeMuse(probeOutcome.native);
    }

    let detectedMusePath = probeOutcome.musePath;
    if (
      configuredPath &&
      (probeOutcome.runtime === "native" ? isWindowsAbs(configuredPath) : probeOutcome.runtime === "posix" && configuredPath.includes("/"))
    ) {
      detectedMusePath = existsSync(configuredPath) ? configuredPath : null;
    }

    // A GUI launch does not source shell profiles, and an in-app install must work without restarting it.
    if (!detectedMusePath && this.options.platform === "linux" && (!configuredPath || configuredPath === "muse")) {
      const managedBinPath = join(this.options.home, ".local", "bin", "muse");
      try {
        await access(managedBinPath, constants.X_OK);
        if ((await stat(managedBinPath)).isFile()) {
          detectedMusePath = managedBinPath;
        }
      } catch {}
    }
    if (detectedMusePath && this.options.platform === "linux") {
      const testExecResult = await this.options.exec(detectedMusePath, ["--version"], {
        timeoutMs: 5000,
        env: { ...process.env, HOME: this.options.home, MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" },
      });
      if (testExecResult.exitCode !== 0 || testExecResult.timedOut || !testExecResult.stdout.trim()) {
        detectedMusePath = null;
      }
    }

    const computedEnvView: EnvView = {
      platform: probeOutcome.platform,
      runtime: probeOutcome.runtime,
      wslAvailable: probeOutcome.wslAvailable,
      defaultDistro:
        probeOutcome.runtime === "wsl"
          ? (probeOutcome.museDistro ?? probeOutcome.defaultDistro)
          : probeOutcome.defaultDistro,
      museFound: detectedMusePath !== null,
      musePath: detectedMusePath,
      version: ANCILLA_VERSION,
      persistent: this.options.dataDir !== ":memory:",
    };
    this.envCache = { at: Date.now(), value: computedEnvView };
    return computedEnvView;
  }

  private nextSseEventId = 0;

  private serveEvents(outgoingRes: ServerResponse, req?: IncomingMessage, url?: URL): void {
    outgoingRes.socket?.setNoDelay?.(true);
    outgoingRes.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    outgoingRes.flushHeaders?.();
    const rawHeader = req?.headers?.["last-event-id"];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const rawCursor = headerVal ?? url?.searchParams.get("lastEventId") ?? undefined;
    const parsedCursor = rawCursor !== undefined && /^\d+$/.test(rawCursor.trim()) ? Number.parseInt(rawCursor.trim(), 10) : undefined;
    const auth = req ? this.authenticateBearer(req) : null;
    const deviceId = auth?.kind === "device" ? auth.deviceId : null;
    const replayGap =
      parsedCursor !== undefined &&
      (parsedCursor > this.nextSseEventId ||
        (parsedCursor > 0 &&
          (this.sseReplayMeta.length === 0 || parsedCursor + 1 < this.sseReplayMeta[0]!.id)));
    this.sse.add(
      outgoingRes,
      `event: ancilla\ndata: ${JSON.stringify({ type: "hello", version: ANCILLA_VERSION, instanceId: this.instanceId, replayGap })}\n\n`,
      parsedCursor,
      deviceId,
    );
  }

  private async serveStatic(
    requestedUrlPath: string,
    outgoingRes: ServerResponse,
    incomingReq?: IncomingMessage,
    targetUrl?: URL,
  ): Promise<boolean> {
    const baseStaticDir = this.options.staticDir;
    if (!baseStaticDir) {
      return (false);
    }
    const subpath = requestedUrlPath === "/" ? "/index.html" : requestedUrlPath;
    const normalizedFullPath = normalize(join(baseStaticDir, subpath));
    if (!normalizedFullPath.startsWith(baseStaticDir + sep) && normalizedFullPath !== baseStaticDir) {
      return (false);
    }
    try {
      const targetStat = await stat(normalizedFullPath);
      const actualFilePath = targetStat.isDirectory() ? join(normalizedFullPath, "index.html") : normalizedFullPath;
      const fileBytes = await readFile(actualFilePath);
      const isImmutableAsset = actualFilePath.includes(`${sep}assets${sep}`);
      const activeToken = this.options.token;
      const queryToken = targetUrl?.searchParams.get("token") ?? null;
      if (activeToken && queryToken !== null && incomingReq && this.foreignOrigin(incomingReq) === null && safeEqual(queryToken, activeToken)) {
        const useHmacSession = this.options.hmacSessionCookies === true;
        const cookieName = useHmacSession ? AncillaServer.AUTH_SESSION_COOKIE : AncillaServer.AUTH_COOKIE;
        const cookieValue = useHmacSession ? this.issueSessionCookie(604800) : activeToken;
        const isHttpsTransport =
          headerText(incomingReq, "x-forwarded-proto")?.toLowerCase().split(",")[0]?.trim() === "https";
        const secureAttr = isHttpsTransport ? "; Secure" : "";
        if (useHmacSession) {
          outgoingRes.setHeader("set-cookie", [
            `${cookieName}=${encodeURIComponent(cookieValue)}; Path=/; HttpOnly; Max-Age=604800; SameSite=Lax${secureAttr}`,
            `${AncillaServer.AUTH_COOKIE}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax${secureAttr}`,
          ]);
        } else {
          outgoingRes.setHeader(
            "set-cookie",
            `${cookieName}=${encodeURIComponent(cookieValue)}; Path=/; HttpOnly; Max-Age=604800; SameSite=Lax${secureAttr}`,
          );
        }
      }
      outgoingRes.writeHead(200, {
        "content-type": MIME[extname(actualFilePath)] ?? "application/octet-stream",
        "cache-control": isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
        ...FRAME_HEADERS,
      });
      outgoingRes.end(fileBytes);
      return (true);
    } catch {
      return (false);
    }
  }

  private liveFor(sessionIdentifier: string): LiveState {
    let liveSessionState = this.live.get(sessionIdentifier);
    if (!liveSessionState) {
      liveSessionState = {
        activeTurnId: null,
        turnStartedAt: null,
        turnHost: null,
        pendingApprovals: new Set(),
        pendingApprovalDetails: new Map(),
        pendingInputs: new Set(),
        pendingInputDetails: new Map(),
        lastTerminal: null,
        lastError: null,
        goal: null,
        goalSeq: 0,
        goalCursor: null,
        activityRevision: 0,
        viewHealth: null,
        readOnlyReason: null,
        provisional: new Set(),
        liveItems: new Map(),
        completedToolCalls: 0,
        failedToolCalls: 0,
        lastEventAt: 0,
      };
      this.live.set(sessionIdentifier, liveSessionState);
    }
    return liveSessionState;
  }

  private listSessionApprovalDetails(): SessionApprovalView[] {
    const out: SessionApprovalView[] = [];
    for (const [sessionId, liveState] of this.live) {
      for (const [approvalId, params] of liveState.pendingApprovalDetails) {
        const requirementId = params["currentRequirementId"] ?? params["requirementId"] ?? null;
        out.push({
          sessionId,
          approvalId,
          requirementId,
          params,
        });
      }
    }
    return out;
  }

  private liveView(sessionIdentifier: string): LiveView | null {
    const liveSessionState = this.live.get(sessionIdentifier);
    if (!liveSessionState) {
      return (null);
    }
    const view: LiveView = {
      activeTurnId: liveSessionState.activeTurnId,
      turnStartedAt: liveSessionState.turnStartedAt,
      pendingApprovals: liveSessionState.pendingApprovals.size,
      pendingInputs: liveSessionState.pendingInputs.size,
      lastTerminal: liveSessionState.lastTerminal,
      lastError: liveSessionState.lastError,
      goal: liveSessionState.goal,
      viewHealth: liveSessionState.viewHealth,
    };
    return (view);
  }

  private emitStatus(sessionIdentifier: string): void {
    this.emit("ancilla", {
      type: "session-status",
      sessionId: sessionIdentifier,
      live: this.liveView(sessionIdentifier),
    });
  }

  private summary(sessionRow: SessionRecord, workspaceCwd: string): Record<string, unknown> {
    const normalizedProvider = this.normalizeProviderId(sessionRow.providerId);
    const summaryData: Record<string, unknown> = {
      sessionId: sessionRow.id,
      cwd: sessionRow.generalWorkspace ? "" : workspaceCwd,
      scope: sessionRow.generalWorkspace ? "general" : "project",
      title: sessionRow.title,
      titleSource: sessionRow.titleSource,
      turnCount: sessionRow.turnCount,
      modelId: sessionRow.modelId,
      origin: sessionRow.origin,
      archived: sessionRow.archived,
      createdAt: sessionRow.createdAt,
      activityAt: sessionRow.activityAt,
      settled: sessionRow.settledOverride === "settled",
      settledAt: sessionRow.settledAt,
      unsettledAt: sessionRow.unsettledAt,
      sandboxDisabled: sessionRow.sandboxDisabled,
      providerId: normalizedProvider,
      capabilities: capabilitiesForProvider(normalizedProvider),
      accountId: sessionRow.accountId,
      live: this.liveView(sessionRow.id),
    };
    return (summaryData);
  }

  private isBusy(sessionIdentifier: string): boolean {
    const liveSession = this.live.get(sessionIdentifier);
    return Boolean(
      liveSession &&
        (liveSession.activeTurnId ||
          liveSession.pendingApprovals.size > 0 ||
          liveSession.pendingInputs.size > 0),
    );
  }

  /**
   * Whether a research run of this thread is in flight in this process, by the job map. Not `isBusy`, which is about
   * the thread's own turn and also decides whether a refresh may load an unloaded thread, and not a row that says
   * `running`, which a stale one does for good.
   */
  private hasLiveResearch(sessionId: string): boolean {
    return this.researchJobs.hasLiveRun(sessionId) || this.orchestratorJobs.hasLiveRun(sessionId);
  }

  /**
   * Whether closing the hosts now would cut something off: a thread with a turn, approval or question open, a
   * research run in flight, a host still starting (for a thread about to be created on it, or only to read a model
   * list) or a compaction or fork that holds one.
   */
  private anythingRunning(): boolean {
    return (
      [...this.live.keys()].some((sessionId) => this.isBusy(sessionId)) ||
      this.store.listRunningResearchRuns().some((run) => this.researchJobs.isActive(run.id)) ||
      this.orchestratorJobs.counts().live > 0 ||
      this.starting.size > 0 ||
      this.hostWork > 0
    );
  }

  /** Runs `work` while counting it in `anythingRunning`: a compaction or fork shows no turn, yet closing its host ends it. */
  private async holdingHost<T>(work: () => Promise<T>): Promise<T> {
    this.hostWork += 1;
    try {
      return await work();
    } finally {
      this.hostWork -= 1;
    }
  }


  private wake(sessionIdentifier: string): void {
    const sessionRecord = this.store.getSession(sessionIdentifier);
    if (!sessionRecord || sessionRecord.settledOverride === null) {
      return;
    }
    this.store.updateSession(sessionIdentifier, {
      settledOverride: null,
      settledAt: null,
      unsettledAt: sessionRecord.settledOverride === "settled" ? nowIso() : sessionRecord.unsettledAt,
    });
    this.notifySessionsChange();
  }

  private autoSettle(): void {
    const thresholdDays = this.options.autoSettleDays;
    if (thresholdDays === null || this.closed) {
      return;
    }
    const settleCutoffIso = new Date(Date.now() - thresholdDays * 86_400_000).toISOString();
    let didChange = false;
    for (const candidateRecord of this.store.listSettleCandidates(settleCutoffIso)) {
      if (this.isBusy(candidateRecord.id) || this.hasLiveResearch(candidateRecord.id)) {
        continue;
      }
      this.store.updateSession(candidateRecord.id, {
        settledOverride: "settled",
        settledAt: candidateRecord.activityAt,
        unsettledAt: null,
      });
      didChange = true;
    }
    if (didChange) {
      this.notifySessionsChange();
    }
  }

  private runtimeHint(): MuseRuntime | null {
    const currentPlatform = this.options.platform;
    if (currentPlatform !== "win32") {
      return ("posix");
    }
    const configuredRuntime = this.options.runtime;
    if (configuredRuntime === "native" || configuredRuntime === "wsl") {
      return (configuredRuntime);
    }
    const configuredPath = this.options.musePath;
    if (configuredPath && isWindowsAbs(configuredPath)) {
      return ("native");
    }
    if (configuredPath?.startsWith("/")) {
      return ("wsl");
    }
    return (null);
  }

  private async museRuntime(): Promise<MuseRuntime> {
    let determinedRuntime = this.runtimeHint();
    if (!determinedRuntime) {
      if (this.runtimeKnown === null || this.runtimeKnown === undefined) {
        await this.environment(Boolean(false));
      }
      determinedRuntime = this.runtimeKnown ?? "wsl";
    }
    if (determinedRuntime === "wsl" && !this.options.distro && !this.distroKnown) {
      await this.environment(Boolean(false));
    }
    return (determinedRuntime);
  }

  private wslDistro(): string {
    const configuredDistro = this.options.distro ?? this.distroKnown ?? FALLBACK_DISTRO;
    return (configuredDistro);
  }

  private wslEnvFor(
    envOverlay: Record<string, string> | null = null,
    forwardEnvVars: string[] = [],
  ): Record<string, string> | undefined {
    const filteredBaseEnv = this.wslEnvWithout(envOverlay);
    if (Object.keys(filteredBaseEnv).length === 0 && !envOverlay && forwardEnvVars.length === 0) {
      return (undefined);
    }
    return wslSpawnEnv({ ...process.env, ...(envOverlay ?? {}) }, filteredBaseEnv, forwardEnvVars);
  }

  private wslEnvWithout(
    envOverlay: Record<string, string | undefined> | null | undefined,
  ): Record<string, string> {
    const uppercaseOverlayKeys = new Set(Object.keys(envOverlay ?? {}).map((key) => key.toUpperCase()));
    return Object.fromEntries(
      Object.entries(this.options.wslEnv).filter(([envKey]) => !uppercaseOverlayKeys.has(envKey.toUpperCase())),
    );
  }

  private runPlanned(plannedCommand: { command: string; args: string[] }, targetRuntime: MuseRuntime) {
    const executionEnv =
      this.options.platform === "win32" && targetRuntime === "wsl" ? this.wslEnvFor() : undefined;
    return executionEnv
      ? this.options.exec(plannedCommand.command, plannedCommand.args, { env: executionEnv })
      : this.options.exec(plannedCommand.command, plannedCommand.args);
  }

  private spawnCwdFor(workspaceCwd: string): string {
    if (!workspaceCwd) {
      const activeProcessCwd = process.cwd();
      return (activeProcessCwd);
    }
    const currentPlatform = this.options.platform;
    if (currentPlatform !== "win32") {
      return (workspaceCwd);
    }
    if (isWslAbs(workspaceCwd)) {
      try {
        return toWindowsPath(workspaceCwd);
      } catch {
        const fallbackCwd = process.cwd();
        return (fallbackCwd);
      }
    }
    return (workspaceCwd);
  }

  private hostPathFor(workspaceCwd: string): string {
    if (!workspaceCwd || this.options.platform !== "win32") {
      return (workspaceCwd);
    }
    const currentRuntime = this.runtimeHint() ?? this.runtimeKnown;
    if (currentRuntime === "native") {
      return this.spawnCwdFor(workspaceCwd);
    }
    const wslUncMatch = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(workspaceCwd);
    if (wslUncMatch) {
      const targetDistro = this.wslDistro();
      if (wslUncMatch[1]!.toLowerCase() !== targetDistro.toLowerCase()) {
        throw new HttpError(400, `This folder belongs to WSL ${wslUncMatch[1]}, but Muse is running in ${targetDistro}.`);
      }
      return "/" + (wslUncMatch[2] ?? "").replace(/\\/g, "/");
    }
    if (isWindowsAbs(workspaceCwd)) {
      try {
        return toWslPath(workspaceCwd);
      } catch {
        return workspaceCwd;
      }
    }
    return workspaceCwd;
  }

  /** One host per (provider, account, workspace, posture). Muse coding hosts keep today's exact key format so health & test fixtures stay identical. */
  private hostKey(cwd: string, accountId: string | null, providerId: ProviderId = "muse", posture: HostPosture = "coding"): string {
    if (providerId === "muse") {
      const base = `${accountId ?? "default"}::${this.hostPathFor(cwd) || "__default__"}`;
      return posture === "coding" ? base : `${posture}::${base}`;
    }
    const workspaceKey = providerId === "api" ? (cwd ? normalizeCwd(cwd) : "") : this.cliHostPathFor(cwd, providerId);
    const base = `${providerId}::${accountId ?? "default"}::${workspaceKey || "__default__"}`;
    if (providerId !== "api" && (posture === "orchestrator-ro" || posture === "orchestrator-rw")) {
      return `${posture}::${base}`;
    }
    return base;
  }


  private storePathFor(remoteRootPath: string): string {
    if (!remoteRootPath) {
      return remoteRootPath;
    }
    if (this.options.platform === "win32") {
      const allKnownFolders = this.store.listFolders({ includeHidden: true });
      if (isWslAbs(remoteRootPath)) {
        const matchedFolder = allKnownFolders.find((proj) => {
          try {
            return this.hostPathFor(proj.cwd) === remoteRootPath;
          } catch {
            return false;
          }
        });
        if (matchedFolder) {
          return matchedFolder.cwd;
        }
      }
      if (isWindowsAbs(remoteRootPath)) {
        const winNormalized = win32.normalize(remoteRootPath);
        const canonicalWin = winNormalized.charAt(0).toUpperCase() + winNormalized.slice(1);
        const lowerTarget = canonicalWin.replace(/^\\\\wsl\$\\/i, "\\\\wsl.localhost\\").replace(/\\+$/, "").toLowerCase();
        const matchedWinFolder = allKnownFolders.find((proj) => {
          if (isWindowsAbs(proj.cwd)) {
            const cand = win32
              .normalize(proj.cwd)
              .replace(/^\\\\wsl\$\\/i, "\\\\wsl.localhost\\")
              .replace(/\\+$/, "")
              .toLowerCase();
            return cand === lowerTarget;
          }
          if (isWslAbs(proj.cwd)) {
            try {
              const converted = toWindowsPath(proj.cwd).replace(/\\+$/, "").toLowerCase();
              return converted === lowerTarget;
            } catch {
              return false;
            }
          }
          return false;
        });
        return matchedWinFolder ? matchedWinFolder.cwd : canonicalWin;
      }
    }
    if (this.options.platform !== "win32" || !isWslAbs(remoteRootPath)) {
      return remoteRootPath;
    }
    try {
      return toWindowsPath(remoteRootPath);
    } catch {
      return remoteRootPath;
    }
  }

  /**
   * Where a project folder is on this machine's file system: what the file viewer reads from, where research
   * reports are written, and what the OS opener is handed. A Linux path on Windows resolves through WSL to its
   * `\\wsl.localhost\` share; `localPathFor` alone only knows the `/mnt/x` drives, which is not enough for a
   * project inside a distro.
   */
  private async localRootFor(cwd: string): Promise<string> {
    try {
      return resolveUserPath(cwd, await this.pathContext(cwd)).local;
    } catch {
      return this.localPathFor(cwd);
    }
  }

  /**
   * `localRootFor` for what Ancilla writes into a project. On Windows a rooted Linux path is a path on the current
   * drive, which is never the project: when the folder could not be placed (no distro to reach it through), writing
   * would drop files on the wrong disk, so it is refused instead. A root that is not an absolute path at all would
   * land relative to the daemon's own folder, so it is refused too.
   */
  private async workspaceRootFor(cwd: string): Promise<string> {
    const root = await this.localRootFor(cwd);
    if (this.options.platform === "win32" && root.startsWith("/")) {
      throw new FileError(
        409,
        `Ancilla could not work out where ${cwd} is on this computer (it is a Linux folder and no WSL distribution is available to reach it), so it will not save into it. Start WSL and try again.`,
        "workspaceWrite",
      );
    }
    if (this.options.platform === "win32" && !win32.isAbsolute(root)) {
      throw new FileError(
        409,
        `Ancilla could not work out where ${cwd} is on this computer (it is not a full path), so it will not save into it. Open the project from its full folder path and try again.`,
        "workspaceWrite",
      );
    }
    return root;
  }


  private localPathFor(workspaceCwd: string): string {
    if (this.options.platform === "win32" && isWslAbs(workspaceCwd)) {
      try {
        return toWindowsPath(workspaceCwd);
      } catch {
        return workspaceCwd;
      }
    }
    return workspaceCwd;
  }

  private async pathContext(targetPath: string): Promise<PathContext> {
    const currentPlatform = this.options.platform ?? process.platform;
    const cleanPathValue = targetPath.trim();
    let targetDistro: string | null = this.options.distro ?? null;
    if (
      !targetDistro &&
      currentPlatform === "win32" &&
      cleanPathValue.startsWith("/") &&
      !/^\/mnt\/[A-Za-z](\/|$)/.test(cleanPathValue)
    ) {
      targetDistro = (await this.environment(false)).defaultDistro;
    }
    return { platform: currentPlatform, home: this.options.home ?? homedir(), distro: targetDistro };
  }

  private physicalPathKey(rawPath: string, context: PathContext): string | null {
    try {
      const local = resolveUserPath(rawPath, context).local;
      if (context.platform === "win32") {
        let norm = win32.normalize(local.replace(/^\\\\wsl\$\\/i, "\\\\wsl.localhost\\"));
        if (!/^[A-Za-z]:\\$/.test(norm)) {
          norm = norm.replace(/\\+$/, "");
        }
        return norm.toLowerCase();
      }
      return local === "/" ? "/" : local.replace(/\/+$/, "");
    } catch {
      return null;
    }
  }

  private async reconcileDuplicateProjects(): Promise<void> {
    if (this.options.platform !== "win32") {
      return;
    }
    const roots = this.store.listProjects({ includeHidden: true });
    if (roots.length < 2) {
      return;
    }
    const samplePosix = roots.find((p) => p.cwd.startsWith("/") && !/^\/mnt\/[A-Za-z](\/|$)/.test(p.cwd));
    const context = await this.pathContext(samplePosix?.cwd ?? roots[0]!.cwd);
    const byKey = new Map<string, Project>();
    for (const proj of roots) {
      const key = this.physicalPathKey(proj.cwd, context);
      if (!key) continue;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, proj);
        continue;
      }
      const existingSessions = this.store.listSessionsByProject(existing.id, { includeArchived: true }).length;
      const candidateSessions = this.store.listSessionsByProject(proj.id, { includeArchived: true }).length;
      const preferCandidate =
        candidateSessions > existingSessions ||
        (candidateSessions === existingSessions && Boolean(proj.customName) && !existing.customName);
      const keep = preferCandidate ? proj : existing;
      const dup = preferCandidate ? existing : proj;
      if (this.store.mergeDuplicateProject(keep.cwd, dup.cwd)) {
        byKey.set(key, this.store.getProject(keep.cwd) ?? keep);
      }
    }
  }

  private cloudBackupDir(): string | null {
    if (this.options.backupDir) return resolve(this.options.backupDir);
    if (this.options.dataDir === ":memory:") return null;
    return join(this.options.dataDir, "backups");
  }

  private cloudSyncFor(): CloudSyncManager {
    if (!this.cloudSyncManager) {
      this.cloudSyncManager = new CloudSyncManager({
        dataDir: this.options.dataDir === ":memory:" ? null : this.options.dataDir,
        store: () => {
          const assistant = this.assistantFor(true);
          if (!assistant) throw new HttpError(503, "Assistant store is unavailable.");
          return assistant.store;
        },
        masterKey: this.masterKey,
        ...(this.options.connectorFetch ? { fetchImpl: this.options.connectorFetch } : {}),
        log: (line) => this.log(line),
      });
    }
    return this.cloudSyncManager;
  }

  private assertWorkspaceAllowed(candidatePath: string): void {
    if (this.options.workspaceRoots.length === 0) return;
    if (!isWorkspacePathAllowed(candidatePath, this.options.workspaceRoots)) {
      throw new HttpError(
        403,
        `Path "${candidatePath}" is outside the configured workspace roots (${this.options.workspaceRoots.join(", ")}).`,
      );
    }
  }

  private async canonicalCwd(rawInputPath: string, shouldCreate: boolean): Promise<string> {
    const context = await this.pathContext(rawInputPath);
    try {
      const preResolved = resolveUserPath(rawInputPath, context);
      this.assertWorkspaceAllowed(preResolved.local);
      const resolved = shouldCreate ? await createDirectory(rawInputPath, context) : preResolved;
      this.assertWorkspaceAllowed(resolved.local);
      const normalizedDisplay = normalizeCwd(resolved.display);
      if (context.platform === "win32") {
        const targetKey = this.physicalPathKey(normalizedDisplay, context);
        if (targetKey) {
          const existingFolder = this.store
            .listFolders({ includeHidden: true })
            .find((f) => this.physicalPathKey(f.cwd, context) === targetKey);
          if (existingFolder) {
            return existingFolder.cwd;
          }
        }
      }
      return (normalizedDisplay);
    } catch (dirErr) {
      if (shouldCreate || !(dirErr instanceof PathError)) {
        throw dirErr;
      }
      if (this.options.workspaceRoots.length > 0) {
        // A path that cannot be resolved cannot be checked against the roots, so with roots set it is refused.
        throw new HttpError(
          403,
          `Path "${rawInputPath}" cannot be checked against the configured workspace roots (${this.options.workspaceRoots.join(", ")}).`,
        );
      }
      const fallbackDisplay = normalizeCwd(rawInputPath);
      return (fallbackDisplay);
    }
  }

  private projectView(projectRecord: Project): Record<string, unknown> {
    const foldersWithCloud = projectRecord.folders.map((folderItem) => {
      const cloudMeta = readCloudFolderMeta(this.syncLocalRootFor(folderItem.cwd));
      return {
        cwd: folderItem.cwd,
        displayName: folderItem.displayName,
        ...(folderItem.customName ? { customName: true } : {}),
        ...(cloudMeta ? { cloud: cloudMeta } : {}),
      };
    });
    const primaryCloud = foldersWithCloud[0]?.cloud ?? readCloudFolderMeta(this.syncLocalRootFor(projectRecord.cwd));
    const inheritedProvider = projectRecord.inheritsThreadProvider ? this.threadProvider(null) : null;
    const viewRecord: Record<string, unknown> = {
      cwd: projectRecord.cwd,
      displayName: projectRecord.displayName,
      ...(projectRecord.customName ? { customName: true } : {}),
      ...(primaryCloud ? { cloud: primaryCloud } : {}),
      pinned: projectRecord.pinned,
      activityAt: projectRecord.activityAt,
      inheritsThreadProvider: projectRecord.inheritsThreadProvider,
      defaultProviderId: inheritedProvider ? inheritedProvider.providerId : projectRecord.defaultProviderId,
      defaultAccountId: inheritedProvider ? inheritedProvider.accountId : projectRecord.defaultAccountId,
      folders: foldersWithCloud,
    };
    return (viewRecord);
  }

  private async applyAttachProjectFolder(
    normalizedProjectCwd: string,
    canonicalSubfolder: string,
  ): Promise<Record<string, unknown>> {
    const updatedProject = this.store.addProjectFolder(normalizedProjectCwd, canonicalSubfolder);
    let discoveryWarning: string | null = null;
    try {
      await this.discover(canonicalSubfolder);
    } catch (discErr) {
      discoveryWarning = errorInfo(discErr).message;
    }
    this.notifySessionsChange();
    const resolved = this.store.getProject(normalizedProjectCwd) ?? updatedProject;
    return {
      cwd: canonicalSubfolder,
      project: this.projectView(resolved),
      warning: discoveryWarning,
    };
  }

  private assertFolderNotBusy(normalizedFolderCwd: string): void {
    const folderProject = this.store.getProject(normalizedFolderCwd);
    if (!folderProject) return;
    for (const sess of this.store.listSessionsByProject(folderProject.id, { includeArchived: true })) {
      if (this.isBusy(sess.id) || this.hasLiveResearch(sess.id)) {
        throw new HttpError(409, "Stop the running turn before changing this folder's path.");
      }
    }
  }

  private async detachSessionsFromOldHosts(
    sessions: readonly SessionRecord[],
    newCwd: string,
  ): Promise<void> {
    const detachedHostKeys = new Set<string>();
    for (const sess of sessions) {
      const oldHostKey = this.sessionHosts.get(sess.id);
      if (oldHostKey) {
        detachedHostKeys.add(oldHostKey);
        this.hosts.get(oldHostKey)?.handle.forgetSession?.(sess.id);
      } else {
        for (const host of this.hosts.values()) {
          host.handle.forgetSession?.(sess.id);
        }
      }
      this.sessionHosts.delete(sess.id);
      this.effortApplied.delete(sess.id);
      this.approvalModeApplied.delete(sess.id);

      const providerId = this.normalizeProviderId(sess.providerId);
      if (providerId !== "muse") {
        const nextWorkspaceRoot =
          providerId === "api" ? await this.localRootFor(newCwd) : this.cliHostPathFor(newCwd, providerId);
        this.store.appendSessionEvent(sess.id, "session/workspaceChanged", {
          workspaceRoot: nextWorkspaceRoot,
        });
      }
    }

    const activeBoundHostKeys = new Set(this.sessionHosts.values());
    for (const oldKey of detachedHostKeys) {
      if (activeBoundHostKeys.has(oldKey)) continue;
      const oldHost = this.hosts.get(oldKey);
      if (oldHost && this.isHostIdle(oldHost)) {
        this.forgetHost(oldHost, "Workspace folder changed.");
        await this.closeHost(oldHost);
      }
    }
  }

  private async applyRepointProjectFolder(
    normalizedOldCwd: string,
    canonicalNewCwd: string,
  ): Promise<Record<string, unknown>> {
    if (normalizedOldCwd !== canonicalNewCwd) {
      this.assertFolderNotBusy(normalizedOldCwd);
    }
    const updatedProject = this.store.repointProjectFolder(normalizedOldCwd, canonicalNewCwd);
    const folderProject = this.store.getProject(canonicalNewCwd);
    if (folderProject && normalizedOldCwd !== canonicalNewCwd) {
      await this.detachSessionsFromOldHosts(
        this.store.listSessionsByProject(folderProject.id, { includeArchived: true }),
        canonicalNewCwd,
      );
    }
    this.skillCache.delete(normalizedOldCwd);
    this.skillCache.delete(canonicalNewCwd);
    let discoveryWarning: string | null = null;
    try {
      await this.discover(canonicalNewCwd);
    } catch (discErr) {
      discoveryWarning = errorInfo(discErr).message;
    }
    this.notifySessionsChange();
    const finalProject = this.store.projectForFolder(canonicalNewCwd) ?? updatedProject;
    return {
      cwd: canonicalNewCwd,
      project: this.projectView(finalProject),
      oldCwd: normalizedOldCwd,
      newCwd: canonicalNewCwd,
      warning: discoveryWarning,
    };
  }

  private async addProjectFolder(workspaceCwd: string): Promise<Record<string, unknown>> {
    this.store.upsertProject(workspaceCwd);
    this.store.revealProject(workspaceCwd);
    let potentialWarning: string | null = null;
    let discoveredSessionList: Record<string, unknown>[] = [];
    try {
      discoveredSessionList = await this.discover(workspaceCwd);
    } catch (discErr) {
      potentialWarning = errorInfo(discErr).message;
    }
    this.notifySessionsChange();
    const resolvedProject = this.store.projectForFolder(workspaceCwd);
    return {
      project: resolvedProject ? this.projectView(resolvedProject) : { cwd: workspaceCwd, displayName: workspaceCwd, folders: [] },
      sessions: discoveredSessionList,
      warning: potentialWarning,
    };
  }

  private async cloneRepository(remoteRepoUrl: string, destinationPath: string): Promise<string> {
    const context = await this.pathContext(destinationPath);
    const resolvedTargetPath = resolveUserPath(destinationPath, context);
    const existingEntries = await readdir(resolvedTargetPath.local).catch(() => null);
    if (existingEntries && existingEntries.length > 0) {
      const folderInUseErr = "That folder already exists and is not empty. Pick another name.";
      throw new HttpError(409, folderInUseErr);
    }
    await mkdir((context.platform === "win32" ? win32 : posix).dirname(resolvedTargetPath.local), { recursive: true });
    let githubToken: string | null = null;
    if (/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+/i.test(remoteRepoUrl)) {
      const ghAuth = await this.connectorsFor().registry.validAccessToken("github");
      if (ghAuth.ok) {
        githubToken = ghAuth.token;
      }
    }

    const executeGitClone = async (token: string | null): Promise<void> => {
      const extraHeader = token
        ? `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`
        : null;
      const gitAuthEnv: Record<string, string> = extraHeader
        ? {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
            GIT_CONFIG_VALUE_0: extraHeader,
          }
        : {};
      try {
        if (context.platform === "win32" && resolvedTargetPath.flavor === "posix" && !resolvedTargetPath.display.startsWith("/mnt/")) {
          const forwardKeys = [
            "GIT_TERMINAL_PROMPT/u",
            ...(extraHeader ? ["GIT_CONFIG_COUNT/u", "GIT_CONFIG_KEY_0/u", "GIT_CONFIG_VALUE_0/u"] : []),
          ];
          const spawnEnv = wslSpawnEnv(
            { ...process.env, GIT_TERMINAL_PROMPT: "0", ...gitAuthEnv },
            this.options.wslEnv,
            forwardKeys,
          );
          await runProcess(
            "wsl.exe",
            ["-d", context.distro ?? "", "--", "git", "clone", "--", remoteRepoUrl, resolvedTargetPath.display],
            CLONE_TIMEOUT_MS,
            spawnEnv,
          );
        } else {
          const mergedEnv = extraHeader
            ? {
                ...process.env,
                GIT_TERMINAL_PROMPT: "0",
                WSLENV: [process.env["WSLENV"], "GIT_TERMINAL_PROMPT/u"].filter(Boolean).join(":"),
                ...gitAuthEnv,
              }
            : undefined;
          await runProcess("git", ["clone", "--", remoteRepoUrl, resolvedTargetPath.local], CLONE_TIMEOUT_MS, mergedEnv);
        }
      } catch (err) {
        if (token && err instanceof HttpError) {
          const redactedMsg = err.message
            .split(token)
            .join("[redacted]")
            .split(extraHeader ?? token)
            .join("[redacted]");
          throw new HttpError(err.status, redactedMsg);
        }
        throw err;
      }
    };

    if (githubToken) {
      try {
        await executeGitClone(githubToken);
      } catch {
        await rm(resolvedTargetPath.local, { recursive: true, force: true }).catch(() => undefined);
        await executeGitClone(null);
      }
    } else {
      await executeGitClone(null);
    }
    return resolvedTargetPath.display;
  }

  private async cliMusePath(): Promise<string | null> {
    const targetRuntime = await this.museRuntime();
    const explicitMusePath = this.options.musePath ?? null;
    if (this.options.platform !== "win32") {
      if (explicitMusePath) {
        if (explicitMusePath === "muse" && this.options.platform === "linux") {
          const managedInstalledPath = join(this.options.home, ".local", "bin", "muse");
          try {
            await access(managedInstalledPath, constants.X_OK);
            if ((await stat(managedInstalledPath)).isFile()) return managedInstalledPath;
          } catch {}
        }
        return (explicitMusePath);
      }
      const envPosix = await this.environment(false);
      return (envPosix.musePath);
    }
    if (explicitMusePath && (explicitMusePath.includes("/") || explicitMusePath.includes("\\"))) {
      return (explicitMusePath);
    }
    const envWin = await this.environment(false);
    return (envWin.musePath);
  }

  private async listSkills(workspaceCwd: string, sessionIdentifier?: string | null): Promise<SkillListing> {
    const hostKey = sessionIdentifier ? this.sessionHosts.get(sessionIdentifier) : undefined;
    const managedHost = hostKey ? this.hosts.get(hostKey) : undefined;
    const sessionRow = sessionIdentifier ? this.store.findSession(sessionIdentifier)?.session ?? null : null;
    const providerId = sessionRow
      ? this.normalizeProviderId(sessionRow.providerId)
      : (managedHost?.providerId ?? (await this.resolveDefaultThreadProvider(), this.threadProvider(workspaceCwd).providerId));

    if (providerId !== "muse") {
      const emptyListing: SkillListing = { at: Date.now(), skills: [], paths: new Map(), error: null };
      if (!sessionIdentifier || !managedHost || !capabilitiesForProvider(providerId).supportsSkills) {
        return emptyListing;
      }
      try {
        const liveSessionSkills = await managedHost.manager.listSessionSkills(sessionIdentifier);
        return { ...emptyListing, skills: mergeSessionSkills(liveSessionSkills, []) };
      } catch {
        return emptyListing;
      }
    }

    if (!this.hasCustomHostFactory && !this.hasCustomExec) {
      const env = await this.environment(false);
      if (!env.museFound) {
        return { at: Date.now(), skills: [], paths: new Map(), error: null };
      }
    }

    const cliListing = await this.listCliSkills(workspaceCwd);
    if (!sessionIdentifier || !managedHost) {
      return cliListing;
    }
    try {
      const liveSessionSkills = await managedHost.manager.listSessionSkills(sessionIdentifier);
      return { ...cliListing, skills: mergeSessionSkills(liveSessionSkills, cliListing.skills), error: null };
    } catch {
      return cliListing;
    }
  }

  private async listCliSkills(workspaceCwd: string): Promise<SkillListing> {
    const cacheKey = workspaceCwd || "__default__";
    const cachedSkills = this.skillCache.get(cacheKey);
    if (cachedSkills && !cachedSkills.error && Date.now() - cachedSkills.at < SKILL_CACHE_MS) {
      return cachedSkills;
    }
    const cliArgs = ["skills", "list", "--json"];
    const museExecutablePath = await this.cliMusePath();
    const hostWorkspaceRoot = this.hostPathFor(workspaceCwd);
    if (hostWorkspaceRoot) {
      cliArgs.push("--workspace", hostWorkspaceRoot);
    }
    const targetRuntime = await this.museRuntime();
    const plannedInvocation = planMuseCli({
      platform: this.options.platform,
      distro: this.wslDistro(),
      musePath: museExecutablePath,
      args: cliArgs,
      runtime: targetRuntime,
    });
    const cliResult = await this.runPlanned(plannedInvocation, targetRuntime);
    const parsedSkills = parseSkillList(cliResult.stdout);
    const resolvedListing: SkillListing = parsedSkills
      ? { at: Date.now(), ...parsedSkills, error: null }
      : {
          at: Date.now(),
          skills: [],
          paths: new Map(),
          error:
            cliResult.exitCode === 0
              ? "Muse listed its skills in a form Ancilla does not understand."
              : "Could not list Muse skills. Check that muse runs in a terminal.",
        };
    this.skillCache.set(cacheKey, resolvedListing);
    return resolvedListing;
  }

  private async skillBody(workspaceCwd: string, skillId: string): Promise<string> {
    const skillPath = (await this.listCliSkills(workspaceCwd)).paths.get(skillId);
    if (!skillPath) {
      const skillNotFoundErr = "Muse does not list that skill for this workspace.";
      throw new HttpError(404, skillNotFoundErr);
    }
    const bundledSubpath = /^bundled:\/\/(.+)$/.exec(skillPath)?.[1];
    if (bundledSubpath?.split("/").includes("..")) {
      const invalidSkillPathErr = "That skill's path is not readable.";
      throw new HttpError(400, invalidSkillPathErr);
    }
    const targetRuntime = await this.museRuntime();
    if (targetRuntime === "native") {
      const xdgDataDir = process.env["XDG_DATA_HOME"] || join(this.options.home, ".local", "share");
      const fullSkillFilePath = bundledSubpath
        ? win32.join(xdgDataDir, "muse", "skills", "bundled", ...bundledSubpath.split("/"))
        : skillPath;
      const parsedBody = stripFrontmatter(await readFile(fullSkillFilePath, "utf8").catch(() => ""));
      if (!parsedBody) {
        const readSkillErr = "Could not read that skill's instructions.";
        throw new HttpError(502, readSkillErr);
      }
      return (parsedBody);
    }
    const shellScript = bundledSubpath
      ? 'exec cat -- "${XDG_DATA_HOME:-$HOME/.local/share}/muse/skills/bundled/$1"'
      : 'exec cat -- "$1"';
    const activeDistro = this.wslDistro();
    const plannedCliCmd = planHostCommand({
      platform: this.options.platform,
      distro: activeDistro,
      program: "sh",
      args: ["-c", shellScript, "sh", bundledSubpath ?? skillPath],
    });
    const runResult = await this.runPlanned(plannedCliCmd, targetRuntime);
    const skillBodyText = runResult.exitCode === 0 ? stripFrontmatter(runResult.stdout) : "";
    if (!skillBodyText) {
      const failedReadErr = "Could not read that skill's instructions.";
      throw new HttpError(502, failedReadErr);
    }
    return (skillBodyText);
  }

  private async forkSession(sessionIdentifier: string, sessionManager: SessionManager): Promise<Record<string, unknown>> {
    const sourceSession = this.store.findSession(sessionIdentifier);
    if (!sourceSession) {
      const missingSession = "Unknown session.";
      throw new HttpError(404, missingSession);
    }
    const forkedResult = await sessionManager.forkSession(sessionIdentifier);
    const rawSessionObj = asRecord(asRecord(forkedResult.raw)?.["session"]);
    const savedRecord = this.store.recordSession({
      id: forkedResult.sessionId,
      projectId: sourceSession.session.projectId,
      generalWorkspace: sourceSession.session.generalWorkspace,
      origin: "ancilla",
      title: `${sourceSession.session.title} (fork)`,
      titleSource: "auto",
      modelId: rawSessionObj ? str(rawSessionObj["modelId"]) : sourceSession.session.modelId,
      turnCount: num(rawSessionObj?.["turnCount"]),
      createdAt: normalizeIso(rawSessionObj?.["createdAt"]),
      sandboxDisabled: sourceSession.session.sandboxDisabled,
      providerId: sourceSession.session.providerId,
      accountId: sourceSession.session.accountId,
    });
    const sourceHostKey = this.sessionHosts.get(sessionIdentifier);
    if (sourceHostKey) {
      this.sessionHosts.set(forkedResult.sessionId, sourceHostKey);
    }
    this.liveFor(forkedResult.sessionId);
    this.notifySessionsChange();
    return this.summary(savedRecord, sourceSession.cwd);
  }

  /**
   * The selection `session/setModel` gets for a model id: the catalog's own entry for it, provider and profile
   * included, the way a picker in Muse's client would send it. A bare id is what the UI knows; whether Muse keeps a
   * selection that names no provider across a restart is not something to rely on. The catalog is a request away,
   * so the id alone still goes out when the catalog cannot be read.
   */
  private async modelSelection(manager: SessionManager, sessionId: string, model: unknown): Promise<unknown> {
    const outcome = await this.resolveModelSelection(manager, sessionId, model);
    return (outcome.selection);
  }

  /**
   * `modelSelection`, and whether the catalog lists the id: `false` for an id it lacks, `null` when it could not be
   * read or lists nothing at all, which says nothing about the id. An id the catalog lacks goes out with the
   * provider and profile of the catalog itself, else of the session's active row: Muse 1.4.5 switches to an unlisted
   * id on the same provider, and a selection that names none is not something to rely on. `source` is where the
   * catalog says it came from (`providerCatalog`, or a built-in list such as `bundledCatalog`), for the log: the
   * verdict is the same, because a built-in list cannot say a model is wrong and cannot say it is right.
   */
  private async resolveModelSelection(
    manager: SessionManager,
    sessionId: string,
    model: unknown,
  ): Promise<{ selection: unknown; listed: boolean | null; source: string | null }> {
    const rawModelObj = asRecord(model);
    const targetModelId = str(rawModelObj?.["modelId"]);
    if (!rawModelObj || !targetModelId || (rawModelObj["providerId"] !== undefined && rawModelObj["profileId"] !== undefined)) {
      return { selection: model, listed: null, source: null };
    }
    try {
      const managed = [...this.hosts.values()].find((h) => h.manager === manager) ?? null;
      const result = asRecord(
        managed ? await this.listHostModels(managed, sessionId) : await manager.listModels(sessionId),
      );
      const source = str(result?.["source"]);
      const rows = (Array.isArray(result?.["models"]) ? result["models"] : []).map(asRecord);
      if (rows.length === 0) {
        return { selection: model, listed: null, source };
      }
      const entry = rows.find((m) => str(m?.["modelId"]) === targetModelId) ?? null;
      const selection: Record<string, unknown> = { ...rawModelObj };
      const copy = (from: Record<string, unknown> | null, keys: string[]) => {
        for (const key of keys) {
          if (from && selection[key] === undefined && (typeof from[key] === "string" || from[key] === null)) {
            selection[key] = from[key];
          }
        }
      };
      if (entry) {
        copy(entry, ["providerId", "profileId", "displayLabel"]);
      } else if (result?.["fallbackCatalog"] !== true) {
        copy(result, ["providerId", "profileId"]);
        copy(rows.find((m) => m?.["isActive"] === true) ?? null, ["providerId", "profileId"]);
      }
      return { selection, listed: entry !== null, source };
    } catch {
      return { selection: model, listed: null, source: null };
    }
  }


  /**
   * Puts a thread on a model, the way the picker does and the way a call's thread is put on the one chosen for the voice.
   * An id the catalog does not list is tried on this thread only: Muse keeps it for the session, and a typo is not found
   * out until the next turn. A rejected switch is an error and changes nothing.
   */
  private async setThreadModel(sessionId: string, model: unknown, given?: SessionManager): Promise<void> {
    const manager = given ?? (await this.managerForSession(sessionId));
    const { selection, listed, source } = await this.resolveModelSelection(manager, sessionId, model);
    const modelId = str(asRecord(model)?.["modelId"]);
    // The mark is set first, because the `modelChanged` that answers the switch can arrive before this request does. A
    // list that is only Muse's built-in one (`source` is not `providerCatalog`) proves nothing about the plan, but it
    // cannot tell a typo from a model either, so an id missing from it is a trial just the same.
    const trial = modelId !== null && listed === false;
    const marked = this.modelTrials.get(sessionId);
    if (modelId && trial) {
      this.modelTrials.set(sessionId, modelId);
    } else {
      this.modelTrials.delete(sessionId);
    }
    try {
      await manager.setSessionModel(sessionId, selection);
    } catch (error) {
      // A rejected switch stores nothing and leaves the mark as it was.
      if (marked === undefined) {
        this.modelTrials.delete(sessionId);
      } else {
        this.modelTrials.set(sessionId, marked);
      }
      throw error;
    }
    if (modelId) {
      // The user's pick, kept apart from what Muse reports: a resume that comes back on another model restores it.
      // A trial is no pick, and it must not leave an older one standing either (a pin the thread started with,
      // say): that would be put back over it on the next resume. Cleared, the host's own model wins.
      this.store.updateSession(sessionId, trial ? { modelId, chosenModelId: null } : { modelId, chosenModelId: modelId });
      this.voiceService?.onMuseSessionModelChanged(sessionId, modelId);
      if (trial) {
        // The id comes off the wire: quoted, so a line break in it cannot split the record.
        const providerName = this.hostProviderName(manager.providerId);
        this.log(`${sessionId} tries ${JSON.stringify(modelId)}, which ${source ? `${providerName}'s ${source} list` : `${providerName}'s list`} does not name; kept for this session only`);
      }
    }
  }


  private async restoreChosenModel(
    manager: SessionManager,
    sessionId: string,
    chosen: string | null,
    msp: Record<string, unknown> | null,
  ): Promise<Record<string, unknown> | null> {
    const currentModelId = msp ? str(msp["modelId"]) : null;
    if (!msp || !chosen || currentModelId === chosen) {
      return (msp);
    }
    try {
      const selection = await this.modelSelection(manager, sessionId, { modelId: chosen });
      await manager.setSessionModel(sessionId, selection);
      return ({ ...msp, modelId: chosen });
    } catch (err) {
      const logMsg = `could not put ${sessionId} back on ${chosen}: ${errorInfo(err).message}`;
      this.log(logMsg);
      return (msp);
    }
  }

  private hostProviderName(providerId: ProviderId): string {
    return providerId === "muse" ? "Muse" : descriptorForProvider(providerId).displayName;
  }

  private sanitizeModelForProvider(modelId: string | null | undefined, providerId: ProviderId): string | null {
    const trimmed = typeof modelId === "string" ? modelId.trim() : "";
    if (!trimmed) return null;
    if (providerId !== "muse" && /^muse-/i.test(trimmed)) return null;
    return trimmed;
  }

  private sanitizeResearchModels(models: ResearchConfig["models"], providerId: ProviderId): ResearchConfig["models"] {
    if (providerId === "muse") return models;
    return {
      supervisor: this.sanitizeModelForProvider(models.supervisor, providerId),
      worker: this.sanitizeModelForProvider(models.worker, providerId),
      writer: this.sanitizeModelForProvider(models.writer, providerId),
    };
  }

  private threadProvider(cwd: string | null): { providerId: ProviderId; accountId: string | null } {
    const project = cwd ? this.store.projectForFolder(cwd) : null;
    if (project && !project.inheritsThreadProvider) {
      return { providerId: project.defaultProviderId, accountId: project.defaultAccountId };
    }
    if (!this.store.hasExplicitThreadProvider() && this.resolvedAutoProvider) {
      return this.resolvedAutoProvider;
    }
    return this.store.threadProvider();
  }

  /**
   * Resolves the global default provider for new threads. Honors explicit user selection and
   * preserves Muse when installed or injected via a custom host factory; otherwise selects the
   * best available configured non-Muse provider (authenticated CLI, configured API/ACP endpoint,
   * or installed CLI) so non-Muse setups work out of the box without hitting a missing Muse CLI.
   */
  private async resolveDefaultThreadProvider(refresh = false): Promise<{ providerId: ProviderId; accountId: string | null }> {
    if (this.store.hasExplicitThreadProvider() || this.hasCustomHostFactory) {
      this.resolvedAutoProvider = null;
      return this.store.threadProvider();
    }
    const configuredMusePath = this.options.musePath;
    if (configuredMusePath && configuredMusePath !== "muse" && existsSync(configuredMusePath)) {
      this.resolvedAutoProvider = null;
      return this.store.threadProvider();
    }
    const env = await this.environment(false);
    if (env.museFound) {
      this.resolvedAutoProvider = null;
      return this.store.threadProvider();
    }
    const probes = await this.probeProvidersCached(refresh);
    const isolator = this.profilesFor();
    const cliCandidates = BUILTIN_PROVIDER_IDS.filter(
      (id) => id !== "muse" && id !== "api" && id !== "acp-custom" && probes[id]?.available,
    );
    for (const providerId of cliCandidates) {
      const probe = probes[providerId]!;
      const auth = await isolator
        .probeAuthStatus({
          providerId,
          accountId: null,
          account: null,
          binaryAvailable: probe.available,
          binaryPath: probe.binaryPath,
          runtime: probe.runtime,
          distro: probe.distro,
          platform: this.options.platform,
          exec: this.options.exec,
        })
        .catch(() => null);
      if (auth?.state === "authenticated") {
        const picked = { providerId, accountId: null };
        this.resolvedAutoProvider = picked;
        return picked;
      }
    }
    const storedAccounts = this.store.listProviderAccounts();
    const usableAccount = storedAccounts.find((acc) => {
      if (acc.providerId === "api") {
        return Boolean(this.resolveAccountApiKey(acc) || this.isLocalApiAccount(acc));
      }
      return acc.providerId === "acp-custom" || acc.providerId.startsWith("acp:");
    });
    if (usableAccount) {
      const picked = { providerId: usableAccount.providerId, accountId: usableAccount.id };
      this.resolvedAutoProvider = picked;
      return picked;
    }
    if (cliCandidates.length > 0) {
      const picked = { providerId: cliCandidates[0]!, accountId: null };
      this.resolvedAutoProvider = picked;
      return picked;
    }
    const anyStoredAccount = storedAccounts.find(
      (acc) => acc.providerId === "api" || acc.providerId === "acp-custom" || acc.providerId.startsWith("acp:"),
    );
    if (anyStoredAccount) {
      const picked = { providerId: anyStoredAccount.providerId, accountId: anyStoredAccount.id };
      this.resolvedAutoProvider = picked;
      return picked;
    }
    this.resolvedAutoProvider = null;
    return this.store.threadProvider();
  }

  private async validateProviderAccount(provider: ProviderId, account: string | null, status = 400): Promise<void> {
    if (account === null) {
      if (provider === "api" || provider === "acp-custom" || provider.startsWith("acp:")) throw new HttpError(status, "Select a configured endpoint or agent.");
    } else if (provider === "muse") {
      await this.profiles.getProfile(account).catch((error) => { throw this.accountError(error); });
    } else if (this.store.getProviderAccount(account)?.providerId !== provider) {
      throw new HttpError(status, "The selected account does not belong to this provider.");
    }
  }

  private async createGeneralWorkspace(): Promise<string> {
    const base = this.options.workspaceRoots[0] ?? (this.options.dataDir === ":memory:" ? tmpdir() : resolve(this.options.dataDir));
    const parent = this.options.dataDir === ":memory:" && !this.options.workspaceRoots.length
      ? base : await ownedDir(base, [".ancilla-general"]);
    this.assertWorkspaceAllowed(parent);
    const directory = await mkdtemp(join(parent, "ancilla-thread-"));
    if (this.options.dataDir === ":memory:") this.temporaryGeneralWorkspaces.add(directory);
    return directory;
  }

  private async startSession(
    cwd: string,
    approvalMode?: ApprovalMode,
    modelId?: string,
    accountId: string | null = null,
    providerId: ProviderId = "muse",
    posture: HostPosture = "coding",
  ): Promise<Record<string, unknown>> {
    const general = !cwd;
    if (!general) this.assertWorkspaceAllowed(cwd);
    const targetProject = this.store.upsertProject(cwd);
    if (general) {
      cwd = await this.createGeneralWorkspace();
    } else {
      this.store.revealProject(cwd);
    }
    const effectivePosture: HostPosture = providerId === "muse" ? posture : "coding";
    const launch = async () => {
      const host = await this.hostFor(cwd, accountId, providerId, effectivePosture);
      const workspaceRoot = providerId === "muse" ? this.hostPathFor(cwd)
        : providerId === "api" ? await this.localRootFor(cwd) : this.cliHostPathFor(cwd, providerId);
      const sessionLaunch = await host.manager.startSession({ workspaceRoot, approvalMode, modelId });
      return { host, sessionLaunch };
    };
    const { host, sessionLaunch } = await launch().catch(async error => {
      if (general) await rmdir(cwd).catch(() => undefined);
      throw error;
    });
    if (approvalMode) {
      this.approvalModeApplied.set(sessionLaunch.sessionId, approvalMode);
    }
    const rawSessionRecord = asRecord(asRecord(sessionLaunch.raw)?.["session"]);
    const savedRecord = this.store.recordSession({
      id: sessionLaunch.sessionId,
      projectId: targetProject.id,
      generalWorkspace: general ? cwd : undefined,
      origin: "ancilla",
      modelId: rawSessionRecord ? str(rawSessionRecord["modelId"]) : null,
      chosenModelId: modelId ?? null,
      createdAt: normalizeIso(rawSessionRecord?.["createdAt"]),
      // The creating host's own flags, not the live switch: a flip's restart may still be closing the old host.
      sandboxDisabled: providerId === "muse" ? host.target.args.includes("--disable-sandbox") : null,
      providerId,
      accountId,
      ...(effectivePosture === "voice" ? { hostPosture: "voice" as const } : {}),
    });
    this.sessionHosts.set(sessionLaunch.sessionId, host.key);
    if (accountId !== null) {
      if (providerId === "muse") {
        await this.profiles.touch(accountId).catch(() => undefined);
      } else {
        this.store.touchProviderAccount(accountId);
      }
    }
    this.liveFor(sessionLaunch.sessionId);
    this.notifySessionsChange();
    return (this.summary(savedRecord, cwd));
  }

  private async prepareAttachments(
    sessionId: string,
    cwd: string,
    rawList: unknown[],
  ): Promise<{ images: TurnImage[]; files: PreparedAttachment[]; prompt: (text: string) => string; accepted: () => void }> {
    const mentions: string[] = [];
    const images: TurnImage[] = [];
    const files: PreparedAttachment[] = [];
    const written: string[] = [];
    if (rawList.length > MAX_ATTACHMENTS) {
      const maxLimitErr = `A message takes at most ${MAX_ATTACHMENTS} files.`;
      throw new HttpError(400, maxLimitErr);
    }
    for (const item of rawList) {
      const rawRec = asRecord(item);
      const b64Data = rawRec ? str(rawRec["base64"]) : null;
      if (!rawRec || !b64Data || !str(rawRec["mediaType"])) {
        const requiredAttachErr = "Each attachment needs a name, a mediaType and base64 bytes.";
        throw new HttpError(400, requiredAttachErr);
      }
      const mediaType = normalizeMediaType(rawRec["mediaType"]);
      const fileName = safeFileName(str(rawRec["name"]));
      const fileBytes = Buffer.from(b64Data, "base64");
      if (fileBytes.length === 0) {
        const emptyAttachErr = `${fileName} has no content.`;
        throw new HttpError(400, emptyAttachErr);
      }
      if (fileBytes.length > MAX_ATTACHMENT_BYTES) {
        const attachSizeErr = `${fileName} is over ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB.`;
        throw new HttpError(413, attachSizeErr);
      }
      const imgWidth = num(rawRec["width"]) ?? null;
      const imgHeight = num(rawRec["height"]) ?? null;
      const isImgAttachment = mediaType.startsWith("image/");
      if (isImgAttachment) {
        images.push({
          base64Data: b64Data,
          mediaType,
          ...(imgWidth !== null && imgHeight !== null ? { width: imgWidth, height: imgHeight } : {}),
        });
        files.push({ name: fileName, mediaType, kind: "image", width: imgWidth, height: imgHeight, bytes: fileBytes });
        continue;
      }
      if (!cwd || cwd.length === 0) {
        const workspaceRequiredErr = `${fileName} needs a workspace to land in.`;
        throw new HttpError(400, workspaceRequiredErr);
      }
      const savedAs = await this.writeIntoWorkspace(sessionId, cwd, fileName, fileBytes, written);
      written.push(savedAs.key);
      mentions.push(`@${[...ATTACHMENT_DIR, savedAs.name].join("/")}`);
      files.push({ name: savedAs.name, mediaType, kind: "file", width: imgWidth, height: imgHeight, bytes: fileBytes });
    }
    const attachmentBundle = {
      images,
      files,
      prompt: (text: string) => [text, ...mentions].filter((part) => part.length > 0).join("\n\n"),
      accepted: () => {
        for (const key of written) {
          this.preparedFiles.delete(key);
        }
      },
    };
    return attachmentBundle;
  }


  /**
   * Puts an attached file in the project, where this machine reaches it: the folder the file viewer and the research
   * reports use, which for a Linux project folder on Windows is its `\\wsl.localhost\` share and not a path on the
   * current drive. A file that an earlier try of this same send wrote, when Muse did not take that send, is the one
   * used again, so a retry does not leave a copy behind.
   */
  private async writeIntoWorkspace(
    sessionId: string,
    cwd: string,
    name: string,
    bytes: Buffer,
    alreadyKept: readonly string[],
  ): Promise<{ name: string; key: string }> {
    const root = await this.workspaceRootFor(cwd);
    const base = [sessionId, name, createHash("sha256").update(bytes).digest("hex")].join("\n");
    // The same file twice in one message is two files, each with its own place to come back to.
    let key = base;
    for (let copy = 1; alreadyKept.includes(key); copy += 1) {
      key = `${base}\n${copy}`;
    }
    const earlier = this.preparedFiles.get(key);
    if (earlier) {
      const stillThere = earlier.root === root && Date.now() - earlier.at < PREPARED_REUSE_MS && (await this.isPreparedFile(root, earlier.name, earlier.size));
      if (stillThere) {
        return { name: earlier.name, key };
      }
      this.preparedFiles.delete(key);
    }
    const saved = await this.attachmentWriter(root, name, bytes);
    this.preparedFiles.set(key, { root, name: saved, size: bytes.length, at: Date.now() });
    while (this.preparedFiles.size > PREPARED_REUSE_MAX) {
      const oldest = this.preparedFiles.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.preparedFiles.delete(oldest);
    }
    return { name: saved, key };
  }

  /** Whether the file a failed send wrote is still there, a plain file, and still the size it was written at. */
  private async isPreparedFile(root: string, name: string, size: number): Promise<boolean> {
    const fullPath = join(root, ...ATTACHMENT_DIR, name);
    const state = await entryState(fullPath).catch(() => "missing");
    if (state !== "file") {
      return (false);
    }
    const fileSize = await stat(fullPath).then((info) => info.size, () => -1);
    return (fileSize === size);
  }

  private recordUsage(
    sessionId: string,
    params: Record<string, unknown>,
    replayed?: { at: string; source: "replay" | "estimate" },
    hostProviderId?: ProviderId,
  ): void {
    const rawUsageRec = asRecord(params["usage"]) ?? {};
    const recordedPromptTokens = num(params["promptTokens"]) ?? num(rawUsageRec["inputTokens"]) ?? 0;
    const recordedOutputTokens = num(rawUsageRec["outputTokens"]) ?? Math.max(0, (num(params["totalTokens"]) ?? 0) - recordedPromptTokens);
    if (recordedPromptTokens === 0 && recordedOutputTokens === 0) {
      return;
    }
    const sessionRecord = this.store.getSession(sessionId);
    const usageKey = str(params["viewCursor"]) ?? `${sessionId}:${str(params["turnId"]) ?? "turn"}:${randomUUID()}`;
    this.store.recordUsage({
      key: usageKey,
      sessionId,
      turnId: str(params["turnId"]),
      modelId: str(params["modelId"]),
      providerId: sessionRecord?.providerId ?? hostProviderId ?? "muse",
      promptTokens: recordedPromptTokens,
      outputTokens: recordedOutputTokens,
      inputTokens: num(rawUsageRec["inputTokens"]) ?? 0,
      cachedTokens: num(rawUsageRec["cachedTokens"]) ?? 0,
      cacheReadTokens: num(rawUsageRec["cacheReadTokens"]) ?? 0,
      cacheWriteTokens: num(rawUsageRec["cacheWriteTokens"]) ?? 0,
      reasoningTokens: num(rawUsageRec["reasoningTokens"]) ?? 0,
      durationMs: num(params["durationMs"]) ?? null,
      at: replayed?.at ?? normalizeIso(params["at"]) ?? nowIso(),
      atSource: replayed?.source ?? "live",
    });
  }

  private backfillUsage(
    sessionId: string,
    events: { method: string; params: Record<string, unknown> }[],
    stored: SessionRecord | null,
    read: { runningPrompt: number | null; truncated: boolean } | null,
  ): void {
    const turnStarts = turnStartTimes(events);
    let newestTotal: number | null = null;
    for (const event of events) {
      if (event.method !== "session/tokenUsage") {
        continue;
      }
      const turnId = str(event.params["turnId"]);
      const when = replayUsageAt({
        turnId,
        itemAt: turnId ? turnStarts.get(turnId) : null,
        activityAt: stored?.activityAt,
        createdAt: stored?.createdAt,
      });
      this.recordUsage(sessionId, event.params, { at: when.at, source: when.verified ? "replay" : "estimate" });
      const total = num(asRecord(event.params["cumulative"])?.["promptTokens"]);
      if (total !== undefined) {
        newestTotal = Math.max(newestTotal ?? 0, total);
      }
    }
    if (read) {
      const expected =
        read.runningPrompt === null && newestTotal === null
          ? null
          : Math.max(read.runningPrompt ?? 0, newestTotal ?? 0);
      this.store.setUsageCoverage(
        sessionId,
        expected === null ? !read.truncated : this.store.sumUsagePrompt(sessionId) >= expected,
      );
    }
  }

  private isLocalApiAccount(account: ProviderAccountRecord | null | undefined): boolean {
    if (!account || account.providerId !== "api") return false;
    if (account.id === "api-mesh-local") return true;
    return isLocalOrPrivateNetworkUrl(account.apiBaseUrl);
  }

  /**
   * Tri-state local classification for a usage row:
   * - `true`: confirmed local / Tailnet / LAN self-hosted call ($0 API cost).
   * - `false`: confirmed non-local cloud API account (prevents UI model-ID regexes from overriding to local).
   * - `undefined`: non-API provider or unlinked orphan row with no local match.
   */
  private classifyUsageRowLocal(
    providerId: ProviderId,
    accountId: string | null,
    modelId: string,
    accountsById: Map<string, ProviderAccountRecord>,
    localModelNames: Set<string>,
  ): boolean | undefined {
    if (providerId !== "api") return undefined;
    if (accountId) {
      const account = accountsById.get(accountId);
      if (account) return this.isLocalApiAccount(account);
      if (accountId === "api-mesh-local") return true;
    }
    if (this.localRuntime?.resolveCatalogModel(modelId)) return true;
    const lower = modelId.trim().toLowerCase();
    if (localModelNames.has(lower)) return true;
    if (
      /(?:^|[-_./:])(gguf|ggml|exl2|mlx|ollama|awq|gptq|qwen4|qwen38|qwen3\.8|nariq|inkling|cellgemma|medgemma|flux-1-dev|kandinsky-imagesr)(?:$|[-_./:])/i.test(
        lower,
      ) ||
      /^(?:ancilla-|unsloth\/|mlx-community\/|lmstudio-community\/|bartowski\/|atomicchat\/|nari-labs\/|thinkingmachines\/)/i.test(
        lower,
      )
    ) {
      return true;
    }
    if (
      /(?:^|[-_./:])qwen3(?:$|[-_./:])/i.test(lower) &&
      !/^(?:(?:alibaba|qwen|dashscope)\/)?qwen3(?:\.\d+)?-(?:max|plus|turbo|flash|coder-plus|coder-flash)(?:$|[-_./:])/i.test(
        lower,
      )
    ) {
      return true;
    }
    return undefined;
  }

  private usageReport(days: number, tz: string | null = null): Record<string, unknown> {
    const reportWindow = usageWindow(days, tz);
    const dayOf = dayBucketer(reportWindow.tz);
    const rows = this.store.listUsage(reportWindow.since);
    const accountsById = new Map<string, ProviderAccountRecord>();
    const localModelNames = new Set<string>();
    for (const acc of this.store.listProviderAccounts()) {
      accountsById.set(acc.id, acc);
      if (this.isLocalApiAccount(acc)) {
        if (acc.defaultModelId) localModelNames.add(acc.defaultModelId.trim().toLowerCase());
        for (const m of acc.customModels) {
          if (m.trim()) localModelNames.add(m.trim().toLowerCase());
        }
      }
    }
    for (const m of this.meshCache.knownModelIds()) {
      if (m.trim()) localModelNames.add(m.trim().toLowerCase());
    }
    if (this.fleetCache?.value.machines) {
      for (const machine of this.fleetCache.value.machines) {
        for (const srv of machine.modelServers) {
          for (const m of srv.models) {
            if (m.trim()) localModelNames.add(m.trim().toLowerCase());
          }
        }
      }
    }
    const bucketsMap = new Map<string, Record<string, unknown>>();
    const threadsMap = new Map<string, Record<string, unknown>>();
    for (const usageRow of rows) {
      const day = dayOf(usageRow.at);
      const usageModelId = usageRow.modelId ?? "unknown";
      const usageProviderId = usageRow.providerId ?? "muse";
      let effectiveAccountId = usageRow.accountId;
      if (usageRow.key.startsWith("orch-direct:")) {
        const rest = usageRow.key.slice("orch-direct:".length);
        const sep = rest.indexOf(":");
        if (sep >= 0) {
          const rawAcc = rest.slice(0, sep);
          try {
            effectiveAccountId = rawAcc ? decodeURIComponent(rawAcc) : null;
          } catch {
            effectiveAccountId = rawAcc || null;
          }
        }
      }
      const localState = this.classifyUsageRowLocal(
        usageProviderId,
        effectiveAccountId,
        usageModelId,
        accountsById,
        localModelNames,
      );
      const isLocal = localState === true;
      const computedCachedTokens = Math.min(usageRow.promptTokens, usageRow.cacheReadTokens || usageRow.cachedTokens);
      const bucketKey = `${day}|${usageProviderId}|${usageModelId}|${isLocal ? "1" : "0"}`;
      const bucket = bucketsMap.get(bucketKey) ?? {
        day,
        providerId: usageProviderId,
        modelId: usageModelId,
        ...(localState !== undefined ? { local: localState } : {}),
        calls: 0,
        promptTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 0,
      };
      if (localState === false) {
        bucket["local"] = false;
      }
      bucket["calls"] = (bucket["calls"] as number) + 1;
      bucket["promptTokens"] = (bucket["promptTokens"] as number) + usageRow.promptTokens;
      bucket["outputTokens"] = (bucket["outputTokens"] as number) + usageRow.outputTokens;
      bucket["cachedTokens"] = (bucket["cachedTokens"] as number) + computedCachedTokens;
      bucket["cacheReadTokens"] = (bucket["cacheReadTokens"] as number) + usageRow.cacheReadTokens;
      bucket["cacheWriteTokens"] = (bucket["cacheWriteTokens"] as number) + usageRow.cacheWriteTokens;
      bucket["reasoningTokens"] = (bucket["reasoningTokens"] as number) + usageRow.reasoningTokens;
      bucket["durationMs"] = (bucket["durationMs"] as number) + (usageRow.durationMs ?? 0);
      bucketsMap.set(bucketKey, bucket);

      const research = usageRow.origin === "research-worker";
      const threadKey = research
        ? `research-workers:${usageRow.projectCwd ?? ""}${usageProviderId !== "muse" ? `:${usageProviderId}` : ""}${usageRow.accountId ? `:${usageRow.accountId}` : ""}`
        : usageRow.sessionId;
      const thread = threadsMap.get(threadKey) ?? {
        sessionId: threadKey,
        title: research ? "DeepResearch workers" : usageRow.sessionTitle,
        cwd: usageRow.projectCwd,
        ...(research ? { kind: "research" } : {}),
        providerId: usageProviderId,
        accountId: usageRow.accountId,
        calls: 0,
        promptTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        modelIds: [] as string[],
        models: [] as Record<string, unknown>[],
        lastAt: usageRow.at,
      };
      thread["calls"] = (thread["calls"] as number) + 1;
      thread["promptTokens"] = (thread["promptTokens"] as number) + usageRow.promptTokens;
      thread["outputTokens"] = (thread["outputTokens"] as number) + usageRow.outputTokens;
      thread["cachedTokens"] = (thread["cachedTokens"] as number) + computedCachedTokens;
      const modelIdList = thread["modelIds"] as string[];
      if (!modelIdList.includes(usageModelId)) {
        modelIdList.push(usageModelId);
      }
      const perModelList = thread["models"] as Record<string, unknown>[];
      const modelShare = perModelList.find(
        (entry) =>
          entry["modelId"] === usageModelId &&
          (entry["providerId"] ?? thread["providerId"]) === usageProviderId &&
          Boolean(entry["local"]) === isLocal,
      );
      if (modelShare) {
        if (localState === false) {
          modelShare["local"] = false;
        }
        modelShare["calls"] = (modelShare["calls"] as number) + 1;
        modelShare["promptTokens"] = (modelShare["promptTokens"] as number) + usageRow.promptTokens;
        modelShare["outputTokens"] = (modelShare["outputTokens"] as number) + usageRow.outputTokens;
        modelShare["cachedTokens"] = (modelShare["cachedTokens"] as number) + computedCachedTokens;
      } else {
        perModelList.push({
          modelId: usageModelId,
          providerId: usageProviderId,
          ...(localState !== undefined ? { local: localState } : {}),
          calls: 1,
          promptTokens: usageRow.promptTokens,
          outputTokens: usageRow.outputTokens,
          cachedTokens: computedCachedTokens,
        });
      }
      thread["lastAt"] = usageRow.at;
      threadsMap.set(threadKey, thread);
    }
    const reportResult: Record<string, unknown> = {
      since: reportWindow.since,
      days,
      tz: reportWindow.tz,
      buckets: [...bucketsMap.values()],
      threads: [...threadsMap.values()].sort((a, b) => ((a["lastAt"] as string) < (b["lastAt"] as string) ? 1 : -1)),
      coverage: this.store.usageCoverage(reportWindow.since),
    };
    return (reportResult);
  }

  /**
   * Plans a shell command inside a project workspace across POSIX, WSL, and native Windows PowerShell (falling back to
   * PowerShell on Windows when WSL is unavailable so local/cloud providers work without WSL or Muse installed).
   */
  private async planWorkspaceCommand(cwd: string, command: string): Promise<PlannedSpawn> {
    if (this.closed) {
      throw new HttpError(503, "Ancilla is shutting down.");
    }
    if (this.options.platform !== "win32") {
      return {
        command: "sh",
        args: ["-c", 'cd "$1" || exit 1; shift; exec "${SHELL:-/bin/sh}" -lc "$1"', "sh", this.hostPathFor(cwd), command],
      };
    }
    const hint = this.runtimeHint();
    let useNative = hint === "native";
    if (!useNative && hint !== "wsl") {
      const env = await this.environment(false).catch(() => null);
      useNative = env?.runtime === "native" || (!env?.wslAvailable && isWindowsAbs(this.spawnCwdFor(cwd)));
    }
    if (useNative) {
      const folder = this.spawnCwdFor(cwd).replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&");
      const powershell = win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const script = `Set-Location -LiteralPath '${folder}' -ErrorAction Stop\n${command}`;
      return {
        command: powershell,
        args: ["-NoProfile", "-NonInteractive", "-Command", script],
        cwd: this.spawnCwdFor(cwd),
      };
    }
    const plan = planHostCommand({
      platform: this.options.platform,
      distro: this.wslDistro(),
      program: "sh",
      args: ["-c", 'cd "$1" || exit 1; shift; exec "${SHELL:-/bin/sh}" -lc "$1"', "sh", this.hostPathFor(cwd), command],
    });
    const wslEnv = this.wslEnvFor();
    return { command: plan.command, args: plan.args, ...(wslEnv ? { env: wslEnv } : {}) };
  }


  private async runInWorkspace(
    cwd: string,
    command: string,
  ): Promise<{ output: string; exitCode: number | null; truncated: boolean; durationMs: number }> {
    const startTimestamp = Date.now();
    if (this.closed) {
      throw new HttpError(503, "Ancilla is shutting down.");
    }

    const activeRuntime = await this.museRuntime();
    if (activeRuntime === "native") {
      const sanitizedFolder = this.spawnCwdFor(cwd).replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&");
      const winRootDir = process.env["SystemRoot"] ?? "C:\\Windows";
      const powershellExe = win32.join(winRootDir, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const executionScript = `Set-Location -LiteralPath '${sanitizedFolder}' -ErrorAction Stop\n${command}`;
      const executionResult = await this.options.shellRunner(powershellExe, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        executionScript,
      ]);
      return {
        ...executionResult,
        output: executionResult.output.replaceAll("\r\n", "\n"),
        durationMs: Date.now() - startTimestamp,
      };
    }

    const resolvedWslDistro = this.wslDistro();
    const commandScript = 'cd "$1" || exit 1; shift; exec "${SHELL:-/bin/sh}" -lc "$1"';
    const commandPlan = planHostCommand({
      platform: this.options.platform,
      distro: resolvedWslDistro,
      program: "sh",
      args: ["-c", commandScript, "sh", this.hostPathFor(cwd), command],
    });
    const executionResult = await this.options.shellRunner(commandPlan.command, commandPlan.args);
    return {
      ...executionResult,
      durationMs: Date.now() - startTimestamp,
    };
  }

  private attachmentView(record: AttachmentRecord): Record<string, unknown> {
    const viewRecord: Record<string, unknown> = {
      id: record.id,
      turnId: record.turnId,
      name: record.name,
      mediaType: record.mediaType,
      kind: record.kind,
      width: record.width,
      height: record.height,
      url: `/api/attachments/${record.id}`,
    };
    return viewRecord;
  }

  private async pageTranscript(
    sessionManager: SessionManager,
    sessionId: string,
  ): Promise<{ events: { method: string; params: Record<string, unknown> }[]; truncated: boolean }> {
    const pagedBatches: unknown[][] = [];
    let pageCursor: string | undefined;
    let isTruncatedHistory = false;
    for (let pageIdx = 0; pageIdx < MAX_HISTORY_PAGES; pageIdx += 1) {
      const pageResult = await sessionManager.pageView(sessionId, { cursor: pageCursor, direction: "backward", limit: HISTORY_PAGE_SIZE });
      pagedBatches.unshift(pageResult.events);
      if (!pageResult.nextCursor || pageResult.events.length === 0) {
        break;
      }
      pageCursor = pageResult.nextCursor;
      isTruncatedHistory = pageIdx === MAX_HISTORY_PAGES - 1;
    }
    const flattenedEvents = pagedBatches.flat().map(stripEvent).filter((e): e is NonNullable<typeof e> => e !== null);
    const historyPayload = {
      events: flattenedEvents,
      truncated: isTruncatedHistory,
    };
    return historyPayload;
  }

  private async loadTranscript(sessionId: string, isRefresh = false): Promise<Record<string, unknown>> {
    const liveState = this.liveFor(sessionId);
    const initialActivitySeq = liveState.activityRevision;
    const initialGoalSeq = liveState.goalSeq;
    const previousActiveTurn = liveState.activeTurnId;

    const storedEntry = this.store.findSession(sessionId);
    const targetProvider = this.normalizeProviderId(storedEntry?.session.providerId);
    const activeHost = await this.hostFor(storedEntry?.cwd ?? "", storedEntry?.session.accountId ?? null, targetProvider);
    const sessionManager = activeHost.manager;

    const detectedActiveTurns = new Set<string>();
    const noteActiveTurn = (sessionData: Record<string, unknown> | null): void => {
      if (sessionData && sessionData["status"] !== "notLoaded") {
        const turnId = str(sessionData["activeTurnId"]);
        if (turnId) detectedActiveTurns.add(turnId);
      }
    };

    let sessionSnapshot: Record<string, unknown> | null = null;
    let inspectionRecord: Record<string, unknown> | null = null;
    let shouldAttemptResume = !isRefresh;

    if (isRefresh) {
      inspectionRecord = asRecord(await sessionManager.readSession(sessionId, false));
      sessionSnapshot = asRecord(inspectionRecord?.["session"]);
      noteActiveTurn(sessionSnapshot);

      const hasPendingQueue = Array.isArray(inspectionRecord?.["pendingRequests"]) && inspectionRecord["pendingRequests"].length > 0;
      const isUnloaded = sessionSnapshot?.["status"] === "notLoaded";
      shouldAttemptResume = isUnloaded && !hasPendingQueue && this.mayLoadUnloaded(sessionId, activeHost);
    }

    let resumedOk = false;
    if (shouldAttemptResume) {
      try {
        const resumePayload = asRecord(await sessionManager.resumeSession(sessionId, true));
        sessionSnapshot = asRecord(resumePayload?.["session"]) ?? sessionSnapshot;
        if (!isRefresh) {
          inspectionRecord = resumePayload;
        }
        resumedOk = true;

        if (this.hosts.get(activeHost.key) === activeHost) {
          this.sessionHosts.set(sessionId, activeHost.key);
        }
        const currentLiveEntry = this.liveFor(sessionId);
        currentLiveEntry.readOnlyReason = null;
        sessionSnapshot = await this.restoreChosenModel(
          sessionManager,
          sessionId,
          storedEntry?.session.chosenModelId ?? null,
          sessionSnapshot,
        );
      } catch (resumeError) {
        const errDetails = errorInfo(resumeError);
        if (errDetails.kind === "sessionInUse") {
          const providerName = this.hostProviderName(activeHost.providerId);
          const lockMessage = errDetails.message.trim() || `Another ${providerName} session has this thread open.`;
          this.liveFor(sessionId).readOnlyReason = lockMessage;
          if (this.sessionHosts.get(sessionId) === activeHost.key) {
            this.sessionHosts.delete(sessionId);
          }
        } else if (!isRefresh) {
          throw resumeError;
        } else {
          this.log(`refresh of ${sessionId} could not load it on ${activeHost.key}: ${errDetails.message}`);
        }
      }
    }

    const calculatedPromptTokens = [
      runningPromptTotal(sessionSnapshot),
      runningPromptTotal(asRecord(asRecord(asRecord(inspectionRecord?.["history"])?.["snapshot"])?.["state"])),
    ].reduce<number | null>((highest, curr) => (curr === null ? highest : Math.max(highest ?? 0, curr)), null);

    let eventLog: { method: string; params: Record<string, unknown> }[] = [];
    let isHistoryTruncated = false;
    let isPagedHistory = false;

    try {
      const pagedData = await this.pageTranscript(sessionManager, sessionId);
      eventLog = pagedData.events;
      isHistoryTruncated = pagedData.truncated;
      isPagedHistory = true;
    } catch (pageError) {
      const errKind = errorInfo(pageError).kind;
      if (errKind !== "sessionInUse" && errKind !== "sessionNotLoaded") {
        throw pageError;
      }
    }

    let isHistoryUnavailable = false;
    if (eventLog.length === 0 && !isRefresh) {
      const fallbackSnapshot = await sessionManager.readSession(sessionId, false).then(asRecord, () => undefined);
      if (fallbackSnapshot === undefined) {
        isHistoryUnavailable = true;
      } else {
        inspectionRecord = fallbackSnapshot;
      }
    }

    if (!sessionSnapshot) {
      sessionSnapshot = asRecord(inspectionRecord?.["session"]);
    }
    eventLog.push(...eventsFromHistory(inspectionRecord));

    const pendingRequests = await sessionManager.listPending(sessionId).catch(() => null);
    const activeApprovals = (pendingRequests?.approvals ?? []).map((appr) => stripSource(asRecord(appr) ?? {}));
    const activeUserInputs = (pendingRequests?.userInputs ?? []).map((input) => stripSource(asRecord(input) ?? {}));

    if (isRefresh && !resumedOk) {
      const freshSessionWrap = asRecord(await sessionManager.readSession(sessionId, true).catch(() => null));
      const laterSession = asRecord(freshSessionWrap?.["session"]);
      if (laterSession) {
        sessionSnapshot = {
          ...(sessionSnapshot ?? {}),
          ...laterSession,
          status: laterSession["status"],
          activeTurnId: laterSession["activeTurnId"] ?? null,
        };
      }
    }

    const currentLive = this.liveFor(sessionId);
    const hasBeenSuperseded = currentLive.activityRevision !== initialActivitySeq;
    const isStatusIdentified = sessionSnapshot !== null && sessionSnapshot["status"] !== "notLoaded";
    noteActiveTurn(sessionSnapshot);

    if (isRefresh && !resumedOk && isStatusIdentified) {
      if (this.hosts.get(activeHost.key) === activeHost) {
        this.sessionHosts.set(sessionId, activeHost.key);
      }
      currentLive.readOnlyReason = null;
    }

    const currentReadOnlyReason = currentLive.readOnlyReason;
    const historyBlock = asRecord(inspectionRecord?.["history"]);
    const noneReasonString = str(historyBlock?.["noneReason"]);
    const isProjectionMissing = noneReasonString === "projectionUnavailable";
    const historyStateItems = asRecord(asRecord(historyBlock?.["snapshot"])?.["state"])?.["items"];

    const isHistoryRendered =
      (historyBlock?.["mode"] === "inline" && Array.isArray(historyBlock["items"])) ||
      (["snapshot", "anchoredSnapshot"].includes(String(historyBlock?.["mode"])) &&
        (Array.isArray(historyStateItems) || asRecord(historyStateItems) !== null));

    if (!hasBeenSuperseded) {
      if (isProjectionMissing) {
        currentLive.viewHealth = { status: "unavailable", reason: noneReasonString };
      } else if (isHistoryRendered) {
        currentLive.viewHealth = null;
      }
    }

    const extractTerminalTurn = (evt: { method: string; params: Record<string, unknown> }): string | null =>
      evt.method === "turn/completed" ? str(evt.params["turnId"]) : null;

    const isTerminalFailed = (evt: { method: string; params: Record<string, unknown> }): boolean =>
      str(evt.params["terminal"]) === "failed";

    const isFreshState = isStatusIdentified && !hasBeenSuperseded;

    if (isFreshState) {
      const activeTurn = str(sessionSnapshot!["activeTurnId"]);
      if (activeTurn !== currentLive.activeTurnId) {
        currentLive.activeTurnId = activeTurn;
        currentLive.turnStartedAt = activeTurn ? nowIso() : null;
      }
      currentLive.turnHost = activeTurn ? activeHost.key : null;
    } else if (!isStatusIdentified && !hasBeenSuperseded && currentLive.activeTurnId) {
      const ongoingTurnId = currentLive.activeTurnId;
      const turnConcluded = eventLog.some((evt) => extractTerminalTurn(evt) === ongoingTurnId && !isTerminalFailed(evt));
      if (turnConcluded) {
        currentLive.activeTurnId = null;
        currentLive.turnStartedAt = null;
        currentLive.turnHost = null;
      }
    }

    if (pendingRequests && isStatusIdentified && !hasBeenSuperseded) {
      currentLive.pendingApprovals = new Set(
        activeApprovals.map((appr) => str(appr["approvalId"])).filter((id): id is string => id !== null),
      );
      currentLive.pendingInputs = new Set(
        activeUserInputs.map((inp) => str(inp["userInputId"])).filter((id): id is string => id !== null),
      );
    }

    const currentRunningTurn = isFreshState ? currentLive.activeTurnId : null;
    const unconfirmedTurnIds = new Set(detectedActiveTurns);
    if (!isFreshState && currentLive.activeTurnId) {
      unconfirmedTurnIds.add(currentLive.activeTurnId);
    }

    const mostRecentStartIndex = eventLog.findLastIndex(
      (evt) => evt.method === "turn/started" && unconfirmedTurnIds.has(str(evt.params["turnId"]) ?? ""),
    );

    const followingEvents = mostRecentStartIndex === -1 ? [] : eventLog.slice(mostRecentStartIndex + 1);
    for (const evt of followingEvents) {
      if (evt.method === "turn/started") {
        const startedId = str(evt.params["turnId"]);
        if (startedId) unconfirmedTurnIds.add(startedId);
      }
    }

    eventLog = eventLog.filter((evt) => {
      const terminalTurnId = extractTerminalTurn(evt);
      if (!terminalTurnId) {
        const keepTurnEvent = true;
        return keepTurnEvent;
      }
      const eventSig = JSON.stringify(evt.params);

      if (terminalTurnId === currentRunningTurn) {
        if (isTerminalFailed(evt)) {
          currentLive.provisional.delete(eventSig);
          currentLive.provisional.add(eventSig);
          if (currentLive.provisional.size > PROVISIONAL_LIMIT) {
            const oldestSig = currentLive.provisional.values().next().value as string;
            currentLive.provisional.delete(oldestSig);
          }
        }
        const discardRunningTurnEvent = false;
        return discardRunningTurnEvent;
      }

      if (unconfirmedTurnIds.has(terminalTurnId) && isTerminalFailed(evt)) {
        const discardFailedTurnEvent = false;
        return discardFailedTurnEvent;
      }

      const isProvisionalSuppressed = isProjectionMissing && currentLive.provisional.has(eventSig);
      return !isProvisionalSuppressed;
    });

    if (!hasBeenSuperseded && previousActiveTurn && currentLive.activeTurnId !== previousActiveTurn) {
      const terminalEvt = [...eventLog].reverse().find((evt) => extractTerminalTurn(evt) === previousActiveTurn);
      const terminalStatus = terminalEvt && currentLive.activeTurnId === null ? (str(terminalEvt.params["terminal"]) ?? "completed") : null;
      const isStatusKnown = terminalStatus !== null && !(terminalStatus === "failed" && isProjectionMissing);
      currentLive.lastTerminal = isStatusKnown ? terminalStatus : null;
      currentLive.lastError =
        isStatusKnown && terminalStatus === "failed"
          ? (str(asRecord(terminalEvt!.params["error"])?.["message"]) ?? "The turn failed.")
          : null;
    } else if (!previousActiveTurn && isFreshState && !isProjectionMissing && currentLive.activeTurnId === null && currentLive.lastTerminal === null) {
      const latestStartIdx = eventLog.findLastIndex((evt) => evt.method === "turn/started");
      const latestCompleteIdx = eventLog.findLastIndex((evt) => evt.method === "turn/completed");
      const closingEvt = latestCompleteIdx > latestStartIdx ? eventLog[latestCompleteIdx]! : null;
      const associatedTurnId = latestStartIdx === -1 ? null : str(eventLog[latestStartIdx]!.params["turnId"]);

      if (closingEvt && (associatedTurnId === null || extractTerminalTurn(closingEvt) === associatedTurnId)) {
        currentLive.lastTerminal = str(closingEvt.params["terminal"]) ?? "completed";
        currentLive.lastError =
          currentLive.lastTerminal === "failed"
            ? (str(asRecord(closingEvt.params["error"])?.["message"]) ?? "The turn failed.")
            : null;
      }
    }

    this.backfillUsage(sessionId, eventLog, storedEntry?.session ?? null, isPagedHistory ? { runningPrompt: calculatedPromptTokens, truncated: isHistoryTruncated } : null);

    for (let idx = eventLog.length - 1; currentLive.goalSeq === initialGoalSeq && idx >= 0; idx -= 1) {
      const evt = eventLog[idx];
      const goalCandidate = evt?.method === "session/goalChanged" ? goalOf(evt.params["goal"]) : undefined;
      if (goalCandidate !== undefined) {
        const viewCursor = str(evt!.params["viewCursor"]);
        if (!isProjectionMissing || currentLive.goal === null || cursorAfter(viewCursor, currentLive.goalCursor)) {
          currentLive.goal = goalCandidate;
          currentLive.goalCursor = viewCursor;
        }
        break;
      }
    }

    const currentSessionTarget = sessionId;
    this.emitStatus(currentSessionTarget);

    if (storedEntry && !hasBeenSuperseded) {
      this.store.recordSession({
        id: sessionId,
        projectId: storedEntry.session.projectId,
        turnCount: num(sessionSnapshot?.["turnCount"]),
        modelId: sessionSnapshot ? str(sessionSnapshot["modelId"]) : null,
        activityAt: normalizeIso(sessionSnapshot?.["updatedAt"]),
      });

      if (storedEntry.session.titleSource === "placeholder") {
        const heuristicTitle = titleFromEvents(eventLog);
        if (heuristicTitle) {
          this.store.updateSession(sessionId, { title: heuristicTitle, titleSource: "auto" });
          this.titleUpgradePending.add(sessionId);
          void this.maybeUpgradeThreadTitle(sessionId, firstUserText(eventLog) ?? "");
          this.notifySessionsChange();
        }
      }
    }

    const sessionRecord = this.store.getSession(sessionId);

    const transcriptResult: Record<string, unknown> = {
      session: sessionRecord && storedEntry ? this.summary(sessionRecord, storedEntry.cwd) : null,
      msp: sessionSnapshot
        ? {
            status: str(sessionSnapshot["status"]),
            activeTurnId: hasBeenSuperseded || !isStatusIdentified ? currentLive.activeTurnId : str(sessionSnapshot["activeTurnId"]),
            modelId: str(sessionSnapshot["modelId"]),
            approvalMode: asRecord(sessionSnapshot["approvalMode"])?.["mode"] ?? null,
            workspaceRoot: str(sessionSnapshot["workspaceRoot"]),
            turnCount: num(sessionSnapshot["turnCount"]) ?? 0,
            contextUsage: asRecord(sessionSnapshot["contextUsage"]) ?? null,
            tokenUsage: asRecord(sessionSnapshot["tokenUsage"]) ?? null,
          }
        : null,
      events: eventLog,
      truncated: isHistoryTruncated,
      attachments: this.store.listAttachments(sessionId).map((item) => this.attachmentView(item)),
      shellRuns: this.store.listShellRuns(sessionId),
      researchRuns: this.researchViews(sessionId),
      orchestratorRuns: this.orchestratorViews(sessionId),
      pending: { approvals: activeApprovals, userInputs: activeUserInputs },
      pendingComplete: pendingRequests !== null && isStatusIdentified && !hasBeenSuperseded,
      historyUnavailable: isProjectionMissing || (noneReasonString !== null && eventLog.length === 0) || isHistoryUnavailable,
      viewHealth: currentLive.viewHealth,
      readOnly: currentReadOnlyReason !== null,
      readOnlyReason: currentReadOnlyReason,
    };
    return transcriptResult;
  }
  private isHiddenResearchItem(rawItem: unknown): boolean {
    const itemRec = asRecord(rawItem);
    const sessionObj = (itemRec && asRecord(itemRec["session"])) ?? itemRec;
    const resolvedId = sessionObj ? str(sessionObj["sessionId"]) : null;
    return resolvedId !== null && this.isResearchSession(resolvedId);
  }

  private async discover(searchDir?: string): Promise<Record<string, unknown>[]> {
    if (!this.hasCustomHostFactory) {
      const env = await this.environment(false);
      if (!env.museFound) {
        return [];
      }
    }
    const targetHost = await this.hostFor(searchDir ?? "");
    const gatheredSessions: unknown[] = [];
    let pageCursor: string | null = null;
    const visitedCursors = new Set<string>();

    for (let pageIdx = 0; pageIdx < DISCOVER_MAX_PAGES; pageIdx += 1) {
      const pageResult = await targetHost.manager.listSessionsPage({
        workspaceRoot: searchDir ? this.hostPathFor(searchDir) : undefined,
        limit: 100,
        cursor: pageCursor,
      });

      for (const item of pageResult.sessions) {
        if (!this.isHiddenResearchItem(item)) {
          gatheredSessions.push(item);
        }
      }

      pageCursor = pageResult.nextCursor;
      if (
        !pageCursor ||
        pageResult.sessions.length === 0 ||
        visitedCursors.has(pageCursor) ||
        gatheredSessions.length >= DISCOVER_LIMIT
      ) {
        break;
      }
      visitedCursors.add(pageCursor);
    }

    const outputViews: Record<string, unknown>[] = [];
    let backfillCount = 0;

    for (const rawSession of gatheredSessions) {
      const sessionRecord = asRecord(rawSession);
      const sessionData = (sessionRecord && asRecord(sessionRecord["session"])) ?? sessionRecord;
      const targetSessionId = sessionData ? str(sessionData["sessionId"]) : null;
      if (!sessionData || !targetSessionId) {
        continue;
      }
      if (this.store.isSessionDeleted(targetSessionId)) {
        continue;
      }

      const existingMatch = this.store.findSession(targetSessionId);
      const existingSession = existingMatch?.session ?? null;
      let effectiveProjectId: number;
      let effectiveProjectCwd: string;

      if (existingMatch) {
        effectiveProjectId = existingMatch.session.projectId;
        effectiveProjectCwd = existingMatch.cwd;
      } else {
        const rootPath = this.storePathFor(firstString(sessionData, ["workspaceRoot"]) ?? searchDir ?? "");
        if (!rootPath) {
          continue;
        }
        const projRecord = this.store.upsertProject(rootPath);
        effectiveProjectId = projRecord.id;
        effectiveProjectCwd = projRecord.cwd;
      }

      const keepExistingTitle =
        existingSession?.titleSource === "user" ||
        (!this.options.syncSessionNames && existingSession !== null && existingSession.titleSource !== "placeholder");

      const nameFromMsp = keepExistingTitle ? null : firstString(sessionData, ["name"]);
      const titleFromMsp = keepExistingTitle ? null : firstString(sessionData, ["title"]);
      const derivedEcho = nameFromMsp ? null : titleFromMsp ? deriveTitle(titleFromMsp) : null;

      const shouldApplyEcho =
        derivedEcho !== null &&
        (!existingSession || existingSession.titleSource === "placeholder" || existingSession.title === derivedEcho);

      const assignedTitle = nameFromMsp ?? (shouldApplyEcho ? derivedEcho : null);

      const storedRow = this.store.recordSession({
        id: targetSessionId,
        projectId: effectiveProjectId,
        origin: existingSession?.origin ?? "tui",
        title: assignedTitle ?? undefined,
        titleSource: assignedTitle ? "auto" : undefined,
        turnCount: num(sessionData["turnCount"]),
        modelId: str(sessionData["modelId"]),
        createdAt: normalizeIso(sessionData["createdAt"]),
        activityAt: normalizeIso(sessionData["updatedAt"]),
      });

      const isTurnRunning = str(sessionData["status"]) === "running" && Boolean(str(sessionData["activeTurnId"]));
      if (isTurnRunning) {
        const liveView = this.liveFor(targetSessionId);
        const activeTurn = str(sessionData["activeTurnId"]);
        if (liveView.activeTurnId !== activeTurn) {
          liveView.activityRevision += 1;
          liveView.activeTurnId = activeTurn;
          liveView.turnStartedAt = null;
        }
        liveView.turnHost = targetHost.key;
        liveView.turnStartedAt = liveView.turnStartedAt ?? nowIso();
        this.sessionHosts.set(targetSessionId, targetHost.key);
      }

      let currentRecord = storedRow;
      if (
        storedRow.settledOverride === "settled" &&
        (isTurnRunning || (storedRow.settledAt !== null && storedRow.activityAt > storedRow.settledAt))
      ) {
        this.wake(targetSessionId);
        currentRecord = this.store.getSession(targetSessionId) ?? storedRow;
      }

      if (nameFromMsp) {
        this.titleUpgradePending.delete(targetSessionId);
      }

      const shouldUpgradeTitle =
        !this.titleUpgradeActive.has(targetSessionId) &&
        (storedRow.titleSource === "placeholder" ||
          (storedRow.titleSource === "auto" && derivedEcho !== null && storedRow.title === derivedEcho));

      if (shouldUpgradeTitle && backfillCount < TITLE_BACKFILL_LIMIT) {
        backfillCount += 1;
        this.titleUpgradePending.add(targetSessionId);
        this.queueTitle(targetSessionId);
      }

      outputViews.push(this.summary(currentRecord, effectiveProjectCwd));
    }

    this.notifySessionsChange();
    return outputViews;
  }

  private queueTitle(targetSessionId: string): void {
    if (this.closed || this.titleQueue.includes(targetSessionId)) {
      return;
    }
    this.titleQueue.push(targetSessionId);
    if (this.titleWorker === null || !this.titleWorker) {
      this.titleWorker = (async () => {
        try {
          await this.drainTitles();
        } finally {
          this.titleWorker = null;
        }
      })();
    }
  }

  private async drainTitles(): Promise<void> {
    while (!this.closed && this.titleQueue.length > 0) {
      const pendingSessionId = this.titleQueue.shift();
      if (!pendingSessionId) break;

      try {
        const sessionRecord = this.store.getSession(pendingSessionId);
        if (!sessionRecord || sessionRecord.titleSource === "user") {
          this.titleUpgradePending.delete(pendingSessionId);
          continue;
        }
        if (sessionRecord.titleSource !== "placeholder" && !this.titleUpgradePending.has(pendingSessionId)) {
          continue;
        }

        const normalizedProvider = this.normalizeProviderId(sessionRecord.providerId);
        const resolvedWorkingDir = normalizedProvider === "muse" ? "" : (this.store.findSession(pendingSessionId)?.cwd ?? "");
        const hostInstance = await this.hostFor(resolvedWorkingDir, sessionRecord.accountId ?? null, normalizedProvider);

        const pageOverview = await hostInstance.manager.pageView(pendingSessionId, { direction: "forward", limit: 30 });
        if (this.closed) return;

        const cleanEvents = pageOverview.events.map(stripEvent).filter((ev): ev is NonNullable<typeof ev> => ev !== null);

        if (sessionRecord.titleSource === "placeholder") {
          const derived = titleFromEvents(cleanEvents);
          if (!derived) {
            this.titleUpgradePending.delete(pendingSessionId);
            continue;
          }
          this.store.updateSession(pendingSessionId, { title: derived, titleSource: "auto" });
          this.titleUpgradePending.add(pendingSessionId);
          this.notifySessionsChange();
        }

        await this.maybeUpgradeThreadTitle(pendingSessionId, firstUserText(cleanEvents) ?? "");
      } catch {
        /* Title upgrades are best-effort */
      }
    }
  }

  private async maybeUpgradeThreadTitle(targetSessionId: string, openingText: string): Promise<void> {
    if (!this.titleUpgradePending.has(targetSessionId) || this.titleUpgradeActive.has(targetSessionId)) {
      return;
    }
    try {
      const titleSettings = this.store.getTitleSettings();
      if (!titleSettings.enabled) {
        return;
      }
      const priorState = this.store.getSession(targetSessionId);
      if (!priorState || priorState.titleSource !== "auto" || !openingText.trim()) {
        this.titleUpgradePending.delete(targetSessionId);
        return;
      }

      this.titleUpgradePending.delete(targetSessionId);
      this.titleUpgradeActive.add(targetSessionId);
      try {
        await this.runThreadTitleUpgrade(targetSessionId, openingText, priorState.title, titleSettings.modelId);
      } finally {
        this.titleUpgradeActive.delete(targetSessionId);
      }
    } catch {
      /* Title upgrade error silently caught; existing title preserved */
    }
  }

  private async runThreadTitleUpgrade(
    targetSessionId: string,
    initialText: string,
    baselineTitle: string,
    configuredModelId: string | null,
  ): Promise<void> {
    const sessionRow = this.store.getSession(targetSessionId);
    if (!sessionRow) {
      return;
    }
    const resolvedProvider = this.normalizeProviderId(sessionRow.providerId);
    let generatedTitleString: string | null = null;

    if (resolvedProvider === "muse") {
      const execOutput = await this.museExec({
        prompt: buildThreadTitlePrompt(initialText),
        modelId: configuredModelId,
        accountId: sessionRow.accountId,
      });
      if (this.closed || execOutput.exitCode !== 0) {
        return;
      }
      generatedTitleString = parseExecTitle(execOutput.stdout);
    } else if (resolvedProvider === "api") {
      generatedTitleString = await this.generateApiThreadTitle(sessionRow, initialText, configuredModelId);
    } else {
      return;
    }

    const cleanTitle = sanitizeThreadTitle(generatedTitleString ?? "", initialText);
    if (!cleanTitle || cleanTitle === baselineTitle) {
      return;
    }

    const latestState = this.store.getSession(targetSessionId);
    if (!latestState || latestState.titleSource !== "auto" || latestState.title !== baselineTitle) {
      return;
    }

    this.store.updateSession(targetSessionId, { title: cleanTitle, titleSource: "auto" });
    if (resolvedProvider === "muse") {
      await this.renameInMuse(targetSessionId, cleanTitle);
    }
    this.notifySessionsChange();
  }

  private async planMuseExec(cliArgs: string[], profileAccountId: string | null): Promise<MuseExecPlan> {
    await this.ensureLinuxMuseStorage(profileAccountId);
    const resolvedPath = await this.cliMusePath();
    const activeRuntime = await this.museRuntime();
    const plannedCmd = planMuseCli({
      platform: this.options.platform,
      distro: this.wslDistro(),
      musePath: resolvedPath,
      args: cliArgs,
      runtime: activeRuntime,
    });

    let profileEnvironment: Record<string, string> | null = null;
    if (profileAccountId) {
      const prof = await this.profiles.getProfile(profileAccountId);
      profileEnvironment = this.profiles.envFor(prof);
    }

    let processEnvironment: NodeJS.ProcessEnv | undefined;
    if (this.options.platform === "win32" && activeRuntime === "wsl") {
      processEnvironment = profileEnvironment
        ? this.wslEnvFor(profileEnvironment, PROFILE_WSLENV)
        : this.wslEnvFor();
    } else if (profileEnvironment || this.options.platform === "linux") {
      processEnvironment = {
        ...process.env,
        HOME: this.options.home,
        ...(profileEnvironment ?? {}),
      };
    }

    return {
      command: plannedCmd.command,
      args: plannedCmd.args,
      ...(processEnvironment ? { env: processEnvironment } : {}),
    };
  }

  private async museExec(execOptions: {
    prompt: string;
    modelId: string | null;
    accountId?: string | null;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<ExecResult> {
    const cmdPlan = await this.planMuseExec(
      museExecArgs(execOptions.prompt, execOptions.modelId),
      execOptions.accountId ?? null,
    );
    return this.options.exec(cmdPlan.command, cmdPlan.args, {
      ...(cmdPlan.env ? { env: cmdPlan.env } : {}),
      ...(execOptions.timeoutMs !== undefined ? { timeoutMs: execOptions.timeoutMs } : {}),
      ...(execOptions.signal ? { signal: execOptions.signal } : {}),
    });
  }

  private async runMuseUsage(usageRequest: MuseUsageCliRequest): Promise<MuseUsageCliResult> {
    const cmdPlan = await this.planMuseExec(["usage", "--json"], usageRequest.accountId);
    let execEnv = cmdPlan.env;
    if (usageRequest.accountId === null && (await this.museRuntime()) !== "wsl") {
      execEnv = {
        ...(execEnv ?? { ...process.env, HOME: this.options.home }),
        MUSE_AUTH_PATH: usageRequest.authPath,
      };
    }
    return this.options.exec(cmdPlan.command, cmdPlan.args, {
      ...(execEnv ? { env: execEnv } : {}),
      signal: usageRequest.signal,
    });
  }

  /** Delivers one session's host notifications to a listener until the returned function is called. */
  private onSessionNotification(sessionId: string, handler: SessionNotificationHandler): () => void {
    let listeners = this.sessionListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.sessionListeners.set(sessionId, listeners);
    }
    listeners.add(handler);
    return () => {
      const current = this.sessionListeners.get(sessionId);
      current?.delete(handler);
      if (current && current.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  /**
   * How long a research session start may take now: the option, else `ANCILLA_RESEARCH_STARTUP_MS`, else two
   * minutes, or three on Windows with Muse in WSL. Read at each start, because where Muse runs can be settled only
   * after the first host came up.
   */
  private researchStartupMs(): number {
    return researchStartupAllowanceMs({
      platform: this.options.platform,
      runtime: this.runtimeHint() ?? this.runtimeKnown,
      option: this.researchStartupOverride.option,
      env: this.researchStartupOverride.env,
    });
  }

  /**
   * A session a research run uses, on the thread's own host so it shares the thread's folder and account: a
   * worker session for one delegated task, or the run's control session for the tool-less model calls that do
   * not fit a command line. Recorded archived under `research-worker`, so it never reaches the sidebar; its usage
   * still lands under the project. The approval mode is the host's default: the runner decides every request
   * itself, and `isResearchSession` keeps such requests out of the live state clients see.
   */
  private async startResearchSession(
    thread: ResearchThread,
    title: string,
    modelId: string | null,
    giveUp?: AbortSignal,
    override?: { providerId?: ProviderId; accountId?: string | null; gpuIds?: readonly number[] },
  ): Promise<WorkerSessionHandle & TurnSession> {
    if (this.closed) {
      throw new Error("Ancilla is shutting down.");
    }
    const providerId = this.normalizeProviderId(override?.providerId ?? thread.providerId);
    const effectiveAccountId = override?.accountId !== undefined ? override.accountId : thread.accountId;
    const key = this.hostKey(thread.cwd, effectiveAccountId, providerId);
    const providerName = this.hostProviderName(providerId);
    // A host that has not answered the starts earlier runs gave up on is sent no more until it does; the wait is
    // bounded by the same allowance as the start itself, which the caller's give-up signal ends.
    await this.waitForStartSlot(key, giveUp, providerName);
    if (this.closed) {
      throw new Error("Ancilla is shutting down.");
    }
    if (giveUp?.aborted) {
      // The caller stopped waiting while this start was released; nobody would read its answer, so it is not sent.
      throw new Error("The research run stopped waiting for this session start.");
    }
    // A run that stops waiting for this start because the allowance passed counts it against the host until the
    // host answers it, one way or the other. A stop does not: a host that is merely slow would otherwise refuse the
    // next run for the time it takes to answer the starts the stopped one left behind.
    let abandoned = false;
    const onGiveUp = (): void => {
      if (!abandoned && giveUp && gaveUpOnTimeout(giveUp)) {
        abandoned = true;
        this.abandonedStarts.set(key, (this.abandonedStarts.get(key) ?? 0) + 1);
      }
    };
    giveUp?.addEventListener("abort", onGiveUp, { once: true });
    try {
      return await this.openResearchSession(thread, title, modelId, giveUp, override);
    } finally {
      giveUp?.removeEventListener("abort", onGiveUp);
      if (abandoned) {
        const left = (this.abandonedStarts.get(key) ?? 1) - 1;
        if (left > 0) {
          this.abandonedStarts.set(key, left);
        } else {
          this.abandonedStarts.delete(key);
        }
        this.wakeStartWaiters();
      }
    }
  }

  /**
   * Returns once the host key has room for another session start: fewer than `MAX_ABANDONED_RESEARCH_STARTS` starts
   * that a run gave up on and the host has not answered. A start that finds the host full waits, and is released
   * when the host answers one of them or when its caller gives up (`giveUp`), whichever comes first; it is not sent
   * meanwhile. Callers always pass the signal, so a call without one is refused instead of waiting without end.
   */
  private async waitForStartSlot(key: string, giveUp: AbortSignal | undefined, providerName = "The provider host"): Promise<void> {
    while ((this.abandonedStarts.get(key) ?? 0) >= MAX_ABANDONED_RESEARCH_STARTS) {
      const outstanding = this.abandonedStarts.get(key) ?? 0;
      if (this.closed) {
        throw new Error("Ancilla is shutting down.");
      }
      if (!giveUp || giveUp.aborted) {
        throw new Error(`${providerName} is still waiting on ${outstanding} earlier session starts on this host and has not answered them; not sending another.`);
      }
      await new Promise<void>((resolve, reject) => {
        const release = (): void => {
          this.startWaiters.delete(release);
          giveUp.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = (): void => {
          this.startWaiters.delete(release);
          reject(new Error(`${providerName} is still waiting on ${outstanding} earlier session starts on this host and has not answered them; not sending another.`));
        };
        this.startWaiters.add(release);
        giveUp.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  /** Lets every start waiting for a slot look again: the count dropped, or the server is closing. */
  private wakeStartWaiters(): void {
    for (const release of [...this.startWaiters]) {
      release();
    }
  }

  private resolveResearchPlacementCandidates(
    modelId: string | null,
    preferredProviderId: ProviderId,
    preferredAccountId: string | null,
  ): OrchestratorAgentSelection[] {
    const out: OrchestratorAgentSelection[] = [];
    const seen = new Set<string>();
    const addCandidate = (providerId: ProviderId, accountId: string | null, targetModelId: string) => {
      if (!targetModelId) return;
      const key = `${providerId}:${accountId ?? ""}:${targetModelId}`.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ providerId, accountId, modelId: targetModelId });
    };
    if (modelId) {
      addCandidate(preferredProviderId, preferredAccountId, modelId);
    }
    const cached = this.orchestratorCatalogCache?.snapshot;
    if (cached && modelId) {
      const needle = modelId.trim().toLowerCase();
      for (const entry of cached.models) {
        if (!entry.available) continue;
        if (
          entry.modelId.toLowerCase() === needle ||
          entry.canonicalId?.toLowerCase() === needle ||
          entry.aliasFor?.toLowerCase() === needle
        ) {
          addCandidate(entry.providerId, entry.accountId, entry.modelId);
        }
      }
    }
    if (modelId && (preferredProviderId === "api" || preferredAccountId?.startsWith("api-mesh-"))) {
      for (const acct of this.store.listProviderAccounts("api")) {
        if (acct.id === "api-mesh-local" || acct.id.startsWith("api-mesh-")) {
          const allAcctModels = [
            ...(acct.defaultModelId ? [acct.defaultModelId] : []),
            ...acct.customModels,
          ];
          const matchedModel = allAcctModels.find((m) => m.toLowerCase() === modelId.toLowerCase());
          if (matchedModel) {
            addCandidate("api", acct.id, matchedModel);
          }
        }
      }
    }
    return out;
  }

  private async openResearchSession(
    thread: ResearchThread,
    title: string,
    modelId: string | null,
    giveUp?: AbortSignal,
    override?: { providerId?: ProviderId; accountId?: string | null; gpuIds?: readonly number[] },
  ): Promise<WorkerSessionHandle & TurnSession> {
    const providerId = this.normalizeProviderId(override?.providerId ?? thread.providerId);
    const effectiveAccountId = override?.accountId !== undefined ? override.accountId : thread.accountId;
    const safeModelId = this.sanitizeModelForProvider(modelId, providerId);
    const host = await this.hostFor(thread.cwd, effectiveAccountId, providerId);
    // A start the host answers after the server began closing must not touch a store that is about to be closed.
    if (this.closed) {
      throw new Error("Ancilla is shutting down.");
    }
    if (giveUp?.aborted) {
      // The caller stopped waiting while the host was still coming up (a cold distro); nobody would read the answer.
      throw new Error("The research run stopped waiting for this session start.");
    }
    const workspaceRoot =
      providerId === "muse"
        ? this.hostPathFor(thread.cwd)
        : providerId === "api"
          ? await this.localRootFor(thread.cwd)
          : this.cliHostPathFor(thread.cwd, providerId);
    const started = await host.manager.startSession({
      workspaceRoot,
      ...(safeModelId ? { modelId: safeModelId } : {}),
    });
    if (override?.gpuIds && override.gpuIds.length > 0 && host.handle instanceof ApiAgentHost) {
      host.handle.setSessionGpuIds(started.sessionId, override.gpuIds);
    }
    if (this.closed) {
      throw new Error("Ancilla is shutting down.");
    }
    const parent = this.store.getSession(thread.sessionId);
    const projectId = parent?.projectId ?? this.store.upsertProject(thread.cwd).id;
    const raw = asRecord(asRecord(started.raw)?.["session"]);
    this.store.recordSession({
      id: started.sessionId,
      projectId,
      generalWorkspace: parent?.generalWorkspace,
      title,
      titleSource: "auto",
      origin: "research-worker",
      modelId: raw ? str(raw["modelId"]) : null,
      chosenModelId: safeModelId,
      createdAt: normalizeIso(raw?.["createdAt"]),
      sandboxDisabled: providerId === "muse" ? host.target.args.includes("--disable-sandbox") : null,
      providerId,
      accountId: effectiveAccountId,
    });
    this.store.updateSession(started.sessionId, { archived: true });
    if (title === "Research control") {
      this.researchControlSessions.add(started.sessionId);
    }
    this.rememberResearchOrigin(started.sessionId, true);
    this.sessionHosts.set(started.sessionId, host.key);
    this.liveFor(started.sessionId);
    return { sessionId: started.sessionId, manager: host.manager };
  }

  /** report.md and sources.json under `.ancilla/research/<runId>/`; the path comes back relative to the folder. */
  private async writeResearchReport(thread: ResearchThread, run: ResearchRunRecord, report: string, state: ResearchRunState): Promise<string | null> {
    if (!thread.cwd) {
      return null;
    }
    // The run's folder is new, so a plain write is enough; a rename over a file a viewer has open fails on Windows.
    const directory = await ownedProjectDir(await this.workspaceRootFor(thread.cwd), [...RESEARCH_DIR, run.id]);
    // Both names are looked at before either is written: a link planted at one must not leave the other behind.
    await assertWritableFile(directory, "report.md");
    await assertWritableFile(directory, "sources.json");
    await writeFile(join(directory, "report.md"), report, "utf8");
    await writeFile(
      join(directory, "sources.json"),
      JSON.stringify({ runId: run.id, question: run.question, registry: state.registry, curated: state.curated }, null, 2),
      "utf8",
    );
    return [...RESEARCH_DIR, run.id, "report.md"].join("/");
  }

  /**
   * Whether a session belongs to a research run (a worker or the control session). Read from the store rather
   * than from memory, so a session started before a restart is still known as one: its approvals and prompts
   * are decided by the runner and never wait on the user, and its messages never earn a title.
   */
  private isResearchSession(sessionId: string): boolean {
    const origin = this.store.getSession(sessionId)?.origin;
    return origin === "research-worker" || origin === "orchestrator-worker";
  }

  /** The thread a run belongs to, as the adapters need it. */
  private researchThreadFor(sessionId: string): ResearchThread | null {
    const found = this.store.findSession(sessionId);
    if (!found) {
      return null;
    }
    return {
      sessionId,
      cwd: found.cwd,
      providerId: this.normalizeProviderId(found.session.providerId),
      accountId: found.session.accountId,
      modelId: found.session.chosenModelId ?? found.session.modelId,
    };
  }

  private researchViews(sessionId: string): ResearchRunView[] {
    return this.store.listResearchRuns(sessionId).map((run) => this.researchJobs.view(run, false));
  }

  /** The DeepResearch routes of section 4.5 of the plan. */
  private async routeResearch(method: string, path: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (method === "GET" && path === "/api/research-settings") {
      this.json(res, 200, this.store.getResearchSettings());
      return true;
    }
    if (method === "PATCH" && path === "/api/research-settings") {
      const body = await this.readBody(req);
      const patch: { enabled?: boolean; config?: Partial<ResearchConfig> } = {};
      if ("enabled" in body) {
        if (typeof body["enabled"] !== "boolean") {
          throw new HttpError(400, "enabled must be a boolean.");
        }
        patch.enabled = body["enabled"];
      }
      if ("config" in body) {
        const config = asRecord(body["config"]);
        if (!config) {
          throw new HttpError(400, "config must be an object.");
        }
        patch.config = config as Partial<ResearchConfig>;
      }
      this.json(res, 200, this.store.setResearchSettings(patch));
      return true;
    }
    if (method === "POST" && path === "/api/research") {
      const body = await this.readBody(req);
      const commandId = str(body["commandId"])?.trim();
      const sessionId = str(body["sessionId"]);
      const question = str(body["question"])?.trim();
      if (!commandId) {
        throw new HttpError(400, "commandId is required.");
      }
      if (!sessionId) {
        throw new HttpError(400, "sessionId is required.");
      }
      const existing = this.store.getResearchRunByCommand(commandId);
      if (existing) {
        // A repeated start is idempotent for its own thread only; the same handle on another thread is a clash.
        if (existing.sessionId !== sessionId) {
          throw new HttpError(409, `commandId ${commandId} already belongs to a research run on another session.`);
        }
        this.json(res, 200, { run: this.researchJobs.view(existing, false) });
        return true;
      }
      if (!question) {
        throw new HttpError(400, "question is required.");
      }
      if (question.length > MAX_RESEARCH_QUESTION_CHARS) {
        throw new HttpError(
          400,
          `The question is too long: ${question.length} characters, and the limit is ${MAX_RESEARCH_QUESTION_CHARS}. Shorten it, or put the material in a file in the project and point the question at it.`,
        );
      }
      const overrides = body["config"] === undefined || body["config"] === null ? null : asRecord(body["config"]);
      if (body["config"] !== undefined && body["config"] !== null && !overrides) {
        throw new HttpError(400, "config must be an object.");
      }
      const settings = this.store.getResearchSettings();
      if (!settings.enabled) {
        throw new HttpError(400, "Deep research is switched off in Settings.");
      }
      const thread = this.researchThreadFor(sessionId);
      if (!thread) {
        throw new HttpError(404, "Unknown session.");
      }
      if (this.orchestratorJobs.hasLiveRun(sessionId)) {
        throw new HttpError(409, "This thread already has an orchestration run in progress.");
      }
      for (const run of this.store.listResearchRuns(sessionId)) {
        if (run.status !== "queued" && run.status !== "running") {
          continue;
        }
        if (this.researchJobs.isActive(run.id)) {
          throw new HttpError(409, "This thread already has a research run in progress.");
        }
        // A row still in flight for a run nobody is running is stale: it is closed out here rather than blocking
        // the thread until the next restart would have done the same.
        this.researchJobs.markInterrupted(run, "The run was found in flight without a job running it.");
        this.log(`research: run ${run.id} was recorded in flight but not running; marked interrupted.`);
      }
      const config = resolveResearchConfig(overrides as Partial<ResearchConfig> | null, settings.config);
      const record = this.store.createResearchRun({ id: uuidv7(), sessionId, commandId, question, config, createdAt: nowIso() });
      this.store.updateSession(sessionId, { activityAt: nowIso() });
      const run = this.researchJobs.start(record, thread);
      this.json(res, 200, { run });
      return true;
    }
    if (method === "GET" && path === "/api/research") {
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId) {
        throw new HttpError(400, "sessionId is required.");
      }
      this.json(res, 200, { runs: this.researchViews(sessionId) });
      return true;
    }
    const exportMatch = path.match(/^\/api\/research\/([^/]+)\/export(?:\/([^/]+))?$/);
    if (exportMatch) {
      return this.routeResearchExport(method, this.segment(exportMatch[1] as string), exportMatch[2] ?? null, req, res);
    }
    const runMatch = path.match(/^\/api\/research\/([^/]+)(?:\/(events|stop|resume))?$/);
    if (!runMatch) {
      return false;
    }
    const runId = this.segment(runMatch[1] as string);
    const action = runMatch[2];
    const record = this.store.getResearchRun(runId);
    if (!record) {
      throw new HttpError(404, "Unknown research run.");
    }
    if (method === "GET" && !action) {
      this.json(res, 200, { run: this.researchJobs.view(record, true) });
      return true;
    }
    if (method === "GET" && action === "events") {
      const after = Number.parseInt(url.searchParams.get("after") ?? "0", 10);
      const limit = Number.parseInt(url.searchParams.get("limit") ?? "500", 10);
      const events = this.store.listResearchEvents(runId, Number.isFinite(after) && after > 0 ? after : 0, Number.isFinite(limit) && limit > 0 ? Math.min(limit, 2000) : 500);
      this.json(res, 200, { events, nextAfter: events.length > 0 ? events[events.length - 1]!.seq : after });
      return true;
    }
    if (method === "POST" && action === "stop") {
      const body = await this.readBody(req);
      if (!this.researchJobs.stop(runId, body["writeReport"] === true) && !this.researchJobs.isActive(runId)) {
        // Nobody is running it. If the row still says it is in flight it is stale, and Stop closes it out instead of
        // answering with a row that goes on saying `running`; one that has ended is left exactly as it is. Read
        // again, after the last await: the record read before it may be a different run's by now.
        const stale = this.store.getResearchRun(runId);
        if (stale && (stale.status === "queued" || stale.status === "running")) {
          this.researchJobs.markInterrupted(stale, "The run was found in flight without a job running it.");
          this.log(`research: run ${stale.id} was stopped while recorded in flight but not running; marked interrupted.`);
        }
      }
      const current = this.store.getResearchRun(runId) ?? record;
      this.json(res, 200, { run: this.researchJobs.view(current, false) });
      return true;
    }
    if (method === "POST" && action === "resume") {
      await this.readBody(req);
      const settings = this.store.getResearchSettings();
      if (!settings.enabled) {
        throw new HttpError(400, "Deep research is switched off in Settings.");
      }
      if (record.status !== "interrupted") {
        throw new HttpError(409, "Only an interrupted research run can be resumed.");
      }
      if (!record.state) {
        throw new HttpError(409, "This interrupted run stopped before its first checkpoint; start a new one.");
      }
      const thread = this.researchThreadFor(record.sessionId);
      if (!thread) {
        throw new HttpError(404, "Unknown session.");
      }
      for (const other of this.store.listResearchRuns(record.sessionId)) {
        if (other.id === record.id || (other.status !== "queued" && other.status !== "running")) {
          continue;
        }
        if (this.researchJobs.isActive(other.id)) {
          throw new HttpError(409, "This thread already has a research run in progress.");
        }
        this.researchJobs.markInterrupted(other, "The run was found in flight without a job running it.");
      }
      this.store.updateSession(record.sessionId, { activityAt: nowIso() });
      const run = this.researchJobs.resume(record, thread);
      this.json(res, 200, { run });
      return true;
    }
    return false;
  }

  /**
   * A report's downloads. POST `/api/research/:runId/export` with `{ format }` renders report.pdf, report.docx or
   * report.html beside report.md and answers with where it went; GET `/api/research/:runId/export/report.<ext>` serves
   * that file as an attachment named after the question.
   */
  private async routeResearchExport(method: string, runId: string, name: string | null, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const run = this.store.getResearchRun(runId);
    if (!run) {
      throw new HttpError(404, "Unknown research run.");
    }
    const thread = this.researchThreadFor(run.sessionId);
    if (method === "POST" && name === null) {
      const body = await this.readBody(req);
      const format = body["format"];
      if (!isExportFormat(format)) {
        throw new HttpError(400, "format must be pdf, docx or html.");
      }
      if (!run.report || !run.report.trim()) {
        throw new HttpError(409, "The run has no report to export.");
      }
      const file = await renderReport(format, run.report, { question: run.question, endedAt: run.endedAt });
      if (!thread?.cwd) {
        throw new HttpError(409, "This thread has no project folder to save into.");
      }
      const fileName = exportFileName(format);
      const directory = await ownedProjectDir(await this.workspaceRootFor(thread.cwd), [...RESEARCH_DIR, run.id]);
      await assertWritableFile(directory, fileName);
      await writeFile(join(directory, fileName), file);
      const relative = [...RESEARCH_DIR, run.id, fileName].join("/");
      this.json(res, 200, { path: relative, name: fileName, size: file.length, url: `/api/research/${encodeURIComponent(run.id)}/export/${fileName}` });
      return true;
    }
    if ((method === "GET" || method === "HEAD") && name !== null) {
      const format = exportFormatOfName(name);
      if (!format) {
        throw new HttpError(404, "Unknown export file.");
      }
      if (!thread?.cwd) {
        throw new HttpError(404, "That export has not been generated yet.");
      }
      // resolveInRoot answers 404 for a file not generated yet, and refuses anything that leaves the folder.
      const { abs } = await resolveInRoot(await this.localRootFor(thread.cwd), [...RESEARCH_DIR, run.id, name].join("/"), thread.cwd);
      await serveExportFile(req, res, abs, format, `${questionSlug(run.question)}.${format}`);
      return true;
    }
    return false;
  }

  private orchestratorViews(sessionId: string): OrchestratorRunView[] {
    return this.store.listOrchestratorRuns(sessionId).map((run) => this.orchestratorJobs.view(run));
  }

  private async getOrchestratorCatalog(refresh = false): Promise<OrchestratorCatalogSnapshot> {
    const now = Date.now();
    if (!refresh && this.orchestratorCatalogCache && now - this.orchestratorCatalogCache.at < 20_000) {
      return this.orchestratorCatalogCache.snapshot;
    }
    const snapshot = await buildOrchestratorCatalog(
      {
        listProviders: async (force) => {
          const view = await this.listProvidersView(force);
          const providers = Array.isArray(view["providers"]) ? (view["providers"] as ProviderSummaryEntry[]) : [];
          return { providers };
        },
        resolveModelsForScope: (providerId, accountId, force) =>
          this.resolveLiveModelCatalog(providerId, accountId, force),
        localRuntime: this.localRuntime,
        getClusterHardware: async (force) => {
          if (!this.fleetPoller) return null;
          if (force || !this.fleetPoller.getLatestSnapshot()) {
            await this.fleetPoller.pollNow({
              forceRefresh: force,
              allowHalfOpenRecovery: force,
            });
          }
          return this.fleetPoller.getClusterHardwareInfo();
        },
      },
      { refresh },
    );
    this.orchestratorCatalogCache = { snapshot, at: Date.now() };
    return snapshot;
  }

  private async buildOrchestratorWorkspaceSnapshot(cwd: string): Promise<string | null> {
    if (!cwd || !cwd.trim()) return null;
    try {
      const localRoot = await this.localRootFor(cwd);
      const parts: string[] = [`Workspace path: ${cwd}`];
      try {
        const listing = await listFolder(localRoot, localRoot, ".");
        const entries = listing.entries.slice(0, 36).map((e) => (e.kind === "dir" ? `${e.path}/` : e.path));
        if (entries.length > 0) {
          parts.push(`Top-level entries: ${entries.join(", ")}${listing.entries.length > 36 ? ", ..." : ""}`);
        }
      } catch {
        // Ignore unreadable folder
      }
      // Bounded recursive inventory so Lead and executors see nested image/doc/code/archive folders immediately.
      try {
        const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".svg", ".heic", ".dcm"]);
        const ARCHIVE_EXTS = new Set([".zip", ".tar", ".tgz", ".gz", ".7z"]);
        const DOC_EXTS = new Set([".md", ".txt", ".pdf", ".docx", ".doc", ".rtf", ".html"]);
        const DATA_EXTS = new Set([".csv", ".tsv", ".json", ".jsonl", ".parquet", ".xlsx", ".xls", ".yaml", ".yml", ".xml", ".nii"]);
        const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".rs", ".go", ".java", ".c", ".cpp", ".h", ".sh", ".sql"]);
        const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".ancilla", "__pycache__", ".venv", "venv", ".next", "target"]);
        let visited = 0;
        let truncated = false;
        let imageCount = 0;
        let archiveCount = 0;
        let docCount = 0;
        let dataCount = 0;
        let codeCount = 0;
        const imageFolders = new Map<string, number>();
        const sampleImages: string[] = [];
        const archivePaths: Array<{ relPath: string; absPath: string; ext: string }> = [];
        const walk = async (relDir: string, depth: number): Promise<void> => {
          if (depth > 3 || visited >= 450) {
            if (visited >= 450) truncated = true;
            return;
          }
          const absDir = relDir ? join(localRoot, relDir) : localRoot;
          let dirEntries;
          try {
            dirEntries = await readdir(absDir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of dirEntries) {
            if (visited >= 450) {
              truncated = true;
              return;
            }
            if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
            visited += 1;
            const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
              if (!SKIP_DIRS.has(entry.name)) {
                await walk(relPath, depth + 1);
              }
              continue;
            }
            if (!entry.isFile()) continue;
            const ext = extname(entry.name).toLowerCase();
            if (IMAGE_EXTS.has(ext)) {
              imageCount += 1;
              const folderKey = relDir || ".";
              imageFolders.set(folderKey, (imageFolders.get(folderKey) ?? 0) + 1);
              if (sampleImages.length < 14) sampleImages.push(relPath);
            } else if (ARCHIVE_EXTS.has(ext)) {
              archiveCount += 1;
              if (archivePaths.length < 5) archivePaths.push({ relPath, absPath: join(absDir, entry.name), ext });
            } else if (DOC_EXTS.has(ext)) {
              docCount += 1;
            } else if (DATA_EXTS.has(ext)) {
              dataCount += 1;
            } else if (CODE_EXTS.has(ext)) {
              codeCount += 1;
            }
          }
        };
        await walk("", 0);
        const peekZipSummary = async (absPath: string): Promise<string | null> => {
          // Pure-Node ZIP Central Directory reader (reads only EOCD + CD headers; zero decompression, zero native addons).
          let fh: Awaited<ReturnType<typeof open>> | null = null;
          try {
            fh = await open(absPath, "r");
            const st = await fh.stat();
            if (st.size < 22) return null;
            const tailLen = Math.min(st.size, 65_557);
            const tailBuf = Buffer.alloc(tailLen);
            await fh.read(tailBuf, 0, tailLen, st.size - tailLen);
            let eocdOff = -1;
            for (let i = tailLen - 22; i >= 0; i -= 1) {
              if (tailBuf.readUInt32LE(i) === 0x06054b50) {
                eocdOff = i;
                break;
              }
            }
            if (eocdOff < 0) return null;
            const totalEntries = tailBuf.readUInt16LE(eocdOff + 10);
            const cdSize = tailBuf.readUInt32LE(eocdOff + 12);
            const cdOffset = tailBuf.readUInt32LE(eocdOff + 16);
            if (cdSize === 0 || cdSize > 4 * 1024 * 1024 || cdOffset + cdSize > st.size) {
              return `${totalEntries} entries (${(st.size / (1024 * 1024)).toFixed(1)} MB)`;
            }
            const cdBuf = Buffer.alloc(cdSize);
            await fh.read(cdBuf, 0, cdSize, cdOffset);
            let pos = 0;
            let zipImgs = 0;
            let fileEntries = 0;
            const samples: string[] = [];
            while (pos + 46 <= cdBuf.length && fileEntries < 5000) {
              if (cdBuf.readUInt32LE(pos) !== 0x02014b50) break;
              const nameLen = cdBuf.readUInt16LE(pos + 28);
              const extraLen = cdBuf.readUInt16LE(pos + 30);
              const commentLen = cdBuf.readUInt16LE(pos + 32);
              const name = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
              pos += 46 + nameLen + extraLen + commentLen;
              if (!name || name.endsWith("/")) continue;
              fileEntries += 1;
              if (IMAGE_EXTS.has(extname(name).toLowerCase())) {
                zipImgs += 1;
              }
              if (samples.length < 4) samples.push(name);
            }
            const imgNote = zipImgs > 0 ? `, ${zipImgs} images` : "";
            const sampleNote = samples.length > 0 ? `, sample: ${samples.join(", ")}` : "";
            return `${(st.size / (1024 * 1024)).toFixed(1)} MB, ${fileEntries} files${imgNote}${sampleNote}`;
          } catch {
            return null;
          } finally {
            await fh?.close().catch(() => undefined);
          }
        };
        const counts: string[] = [];
        if (imageCount > 0) counts.push(`${imageCount} image${imageCount === 1 ? "" : "s"}`);
        if (archiveCount > 0) counts.push(`${archiveCount} archive${archiveCount === 1 ? "" : "s"}`);
        if (docCount > 0) counts.push(`${docCount} doc${docCount === 1 ? "" : "s"}`);
        if (dataCount > 0) counts.push(`${dataCount} data file${dataCount === 1 ? "" : "s"}`);
        if (codeCount > 0) counts.push(`${codeCount} code file${codeCount === 1 ? "" : "s"}`);
        if (counts.length > 0) {
          parts.push(`Recursive inventory (depth<=3${truncated ? ", truncated" : ""}): ${counts.join(", ")}.`);
        }
        if (imageCount > 0) {
          const folderSummary = [...imageFolders.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([dir, n]) => `${dir}/ (${n})`)
            .join(", ");
          parts.push(`Image directories: ${folderSummary}`);
          if (sampleImages.length > 0) {
            parts.push(`Sample image paths: ${sampleImages.join(", ")}${imageCount > sampleImages.length ? ", ..." : ""}`);
          }
        }
        if (archivePaths.length > 0) {
          const archiveSummaries: string[] = [];
          for (const arc of archivePaths) {
            const detail = arc.ext === ".zip" ? await peekZipSummary(arc.absPath) : null;
            archiveSummaries.push(detail ? `${arc.relPath} (${detail})` : arc.relPath);
          }
          parts.push(`Archives: ${archiveSummaries.join("; ")}`);
        }
      } catch {
        // Ignore inventory walk failures
      }
      for (const manifest of ["package.json", "pyproject.toml", "Cargo.toml", "README.md"]) {
        try {
          const file = await readProjectFile(localRoot, localRoot, manifest);
          if (file.content) {
            parts.push(`${manifest}:\n${file.content.slice(0, 500)}`);
            break;
          }
        } catch {
          // Ignore absent manifest
        }
      }
      return parts.join("\n").slice(0, 2600);
    } catch {
      return null;
    }
  }

  private async buildOrchestratorThreadContext(sessionId: string): Promise<OrchestratorThreadContext | null> {
    const found = this.store.findSession(sessionId);
    if (!found) return null;
    const isGeneral = Boolean(found.session.generalWorkspace) || !found.cwd;
    const hasWorkspace = !isGeneral && Boolean(found.cwd);
    const workspaceSnapshot = hasWorkspace ? await this.buildOrchestratorWorkspaceSnapshot(found.cwd) : null;

    const contextParts: string[] = [];

    // Include recent conversation turns from the thread so follow-up orchestrations have conversational continuity.
    try {
      const events = this.store.listSessionEvents(sessionId);
      const chatTurns: string[] = [];
      for (const ev of events) {
        if (ev.method !== "item/completed") continue;
        const item = asRecord(ev.params["item"]);
        if (!item) continue;
        const kind = item["kind"];
        if (kind === "userMessage" || kind === "agentMessage") {
          const text = typeof item["text"] === "string" ? item["text"].trim() : "";
          if (!text) continue;
          const speaker = kind === "userMessage" ? "User" : "Assistant";
          chatTurns.push(`${speaker}: ${text.slice(0, 420)}`);
        }
      }
      if (chatTurns.length > 0) {
        contextParts.push(`Recent thread messages:\n${chatTurns.slice(-6).join("\n")}`);
      }
    } catch {
      // Ignore malformed session event logs
    }

    const priorRuns = this.store.listOrchestratorRuns(sessionId);
    const lastCompleted = [...priorRuns].reverse().find((r) => r.synthesis && r.synthesis.trim());
    if (lastCompleted) {
      contextParts.push(
        `Prior orchestration mission: "${lastCompleted.prompt.slice(0, 200)}"\nPrior synthesis excerpt:\n${lastCompleted.synthesis!.slice(0, 1200)}`,
      );
    }
    const latestRun = priorRuns.length > 0 ? priorRuns[priorRuns.length - 1] : null;
    if (latestRun && latestRun.id !== lastCompleted?.id && (latestRun.status === "failed" || latestRun.status === "interrupted")) {
      contextParts.push(
        `Most recent orchestration run (${latestRun.status}): "${latestRun.prompt.slice(0, 180)}" — ${latestRun.failure ?? "stopped before synthesis"}`,
      );
    }
    const threadContext = contextParts.length > 0 ? contextParts.join("\n\n").slice(0, 2800) : null;

    let localRepoRoot: string | null = null;
    if (hasWorkspace && found.cwd) {
      try {
        const resolvedLocal = await this.localRootFor(found.cwd);
        if (resolvedLocal && existsSync(resolvedLocal)) {
          localRepoRoot = resolvedLocal;
        }
      } catch {
        localRepoRoot = null;
      }
    }

    return {
      sessionId,
      cwd: found.cwd,
      hasWorkspace,
      workspaceSnapshot,
      threadContext,
      localRepoRoot,
    };
  }

  private async startOrchestratorSession(
    thread: OrchestratorThreadContext,
    spec: {
      providerId: ProviderId;
      accountId: string | null;
      modelId: string;
      title: string;
      control: boolean;
      mode?: ExecutorMode;
      worktreePath?: string | null;
      gpuIds?: readonly number[];
      sessionPolicy?: SessionExecutionPolicy;
      giveUp?: AbortSignal;
    },
  ): Promise<TurnSession> {
    if (this.closed) {
      throw new Error("Ancilla is shutting down.");
    }
    const providerId = this.normalizeProviderId(spec.providerId);
    const isReadOnly = spec.control || spec.mode === "pure-inference" || spec.mode === "read-only";
    const hostPosture: HostPosture =
      providerId === "api" ? "coding" : isReadOnly ? "orchestrator-ro" : "orchestrator-rw";
    const key = this.hostKey(thread.cwd, spec.accountId, providerId, hostPosture);
    await this.waitForStartSlot(key, spec.giveUp);
    if (this.closed) {
      throw new Error("Ancilla is shutting down.");
    }
    if (spec.giveUp?.aborted) {
      throw new Error("Orchestrator stopped waiting for session start.");
    }
    let abandoned = false;
    const onGiveUp = (): void => {
      if (!abandoned && spec.giveUp && gaveUpOnTimeout(spec.giveUp)) {
        abandoned = true;
        this.abandonedStarts.set(key, (this.abandonedStarts.get(key) ?? 0) + 1);
      }
    };
    spec.giveUp?.addEventListener("abort", onGiveUp, { once: true });
    let host: ManagedHost;
    let started: { sessionId: string; raw?: unknown };
    try {
      host = await this.hostFor(thread.cwd, spec.accountId, providerId, hostPosture);
      if (this.closed) {
        throw new Error("Ancilla is shutting down.");
      }
      if (spec.giveUp?.aborted) {
        throw new Error("Orchestrator stopped waiting for session start.");
      }
      const targetCwd = spec.worktreePath?.trim() ? spec.worktreePath.trim() : thread.cwd;
      const isControlOrPureInference = spec.control || spec.mode === "pure-inference";
      const museWorkspaceRoot = isControlOrPureInference ? "" : this.hostPathFor(targetCwd);
      const workspaceRoot: string | undefined =
        providerId === "muse"
          ? museWorkspaceRoot || undefined
          : providerId === "api"
            ? spec.worktreePath?.trim()
              ? spec.worktreePath.trim()
              : await this.localRootFor(thread.cwd)
            : this.cliHostPathFor(targetCwd, providerId);
      const effectivePolicy: SessionExecutionPolicy = {
        ...(spec.sessionPolicy ?? {
          mode: spec.control
            ? "pure-inference"
            : spec.mode === "workspace-write"
              ? "workspace-write"
              : "read-only",
        }),
        explicitWorkspaceRoot: !thread.hasWorkspace || (providerId === "muse" && isControlOrPureInference) ? "" : (workspaceRoot ?? ""),
        ...(this.options.dataDir !== ":memory:" ? { maskDataDir: this.options.dataDir } : {}),
      };
      started = await host.manager.startSession({
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        ...(spec.modelId ? { modelId: spec.modelId } : {}),
        ...(isReadOnly ? { approvalMode: "denyUnmatched" as const } : {}),
        sessionPolicy: effectivePolicy,
      });
      if (spec.gpuIds && spec.gpuIds.length > 0 && host.handle instanceof ApiAgentHost) {
        host.handle.setSessionGpuIds(started.sessionId, spec.gpuIds);
      }
    } finally {
      spec.giveUp?.removeEventListener("abort", onGiveUp);
      if (abandoned) {
        const left = (this.abandonedStarts.get(key) ?? 1) - 1;
        if (left > 0) {
          this.abandonedStarts.set(key, left);
        } else {
          this.abandonedStarts.delete(key);
        }
        this.wakeStartWaiters();
      }
    }
    if (this.closed) {
      throw new Error("Ancilla is shutting down.");
    }
    const parent = this.store.getSession(thread.sessionId);
    const projectId = parent?.projectId ?? this.store.upsertProject(thread.cwd).id;
    const raw = asRecord(asRecord(started.raw)?.["session"]);
    this.store.recordSession({
      id: started.sessionId,
      projectId,
      generalWorkspace: parent?.generalWorkspace,
      title: spec.title,
      titleSource: "auto",
      origin: "orchestrator-worker",
      modelId: raw ? str(raw["modelId"]) : spec.modelId,
      chosenModelId: spec.modelId,
      createdAt: normalizeIso(raw?.["createdAt"]),
      sandboxDisabled: providerId === "muse" ? host.target.args.includes("--disable-sandbox") : null,
      providerId,
      accountId: spec.accountId,
      ...(hostPosture !== "coding" ? { hostPosture } : {}),
    });
    this.store.updateSession(started.sessionId, { archived: true });
    if (spec.control) {
      this.orchestratorControlSessions.add(started.sessionId);
    }
    this.rememberResearchOrigin(started.sessionId, true);
    this.sessionHosts.set(started.sessionId, host.key);
    this.liveFor(started.sessionId);
    return { sessionId: started.sessionId, manager: host.manager };
  }

  private async writeOrchestratorSynthesis(
    thread: OrchestratorThreadContext,
    record: OrchestratorRunRecord,
    synthesis: string,
  ): Promise<string | null> {
    if (!thread.hasWorkspace || !thread.cwd) return null;
    const dirSegments = [".ancilla", "orchestrator", record.id];
    const directory = await ownedProjectDir(await this.workspaceRootFor(thread.cwd), dirSegments);
    await assertWritableFile(directory, "synthesis.md");
    await writeFile(join(directory, "synthesis.md"), synthesis, "utf8");
    return [...dirSegments, "synthesis.md"].join("/");
  }

  private parseOrchestratorSelection(raw: unknown, fieldName: string): OrchestratorAgentSelection {
    const rec = asRecord(raw);
    if (!rec) {
      throw new HttpError(400, `${fieldName} must be an object.`);
    }
    const providerRaw = str(rec["providerId"]);
    if (!providerRaw || !isProviderId(providerRaw)) {
      throw new HttpError(400, `${fieldName}.providerId must be a valid providerId.`);
    }
    const modelId = str(rec["modelId"])?.trim();
    if (!modelId || modelId.length > 240) {
      throw new HttpError(400, `${fieldName}.modelId is required.`);
    }
    const accountId = rec["accountId"] === null || rec["accountId"] === undefined ? null : str(rec["accountId"]);
    const role = typeof rec["role"] === "string" && rec["role"].trim() ? rec["role"].trim().slice(0, 120) : null;
    const rawMode = rec["executionMode"];
    const executionMode =
      rawMode === "workspace-write" || rawMode === "read-only" || rawMode === "pure-inference" || rawMode === "visual"
        ? rawMode
        : null;
    const rawEffort = rec["reasoningEffort"];
    const reasoningEffort = isReasoningEffort(rawEffort) ? rawEffort : null;
    const agentKey = typeof rec["agentKey"] === "string" && rec["agentKey"].trim() ? rec["agentKey"].trim().slice(0, 40) : undefined;
    return {
      ...(agentKey ? { agentKey } : {}),
      providerId: providerRaw,
      accountId,
      modelId,
      role,
      executionMode,
      reasoningEffort,
    };
  }

  private async routeOrchestrator(
    method: string,
    path: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (method === "GET" && path === "/api/orchestrator/models") {
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const catalog = await this.getOrchestratorCatalog(refresh);
      this.json(res, 200, catalog);
      return true;
    }

    if (method === "GET" && path === "/api/orchestrator/calibration") {
      const calibrations = this.store.listOrchestratorCalibrations(200);
      this.json(res, 200, { calibrations });
      return true;
    }

    if (method === "POST" && path === "/api/orchestrator/blueprint") {
      const body = await this.readBody(req);
      const orchestrator = this.parseOrchestratorSelection(body["orchestrator"], "orchestrator");
      const rawExecutors = Array.isArray(body["executors"]) ? body["executors"] : [];
      const executors = rawExecutors
        .slice(0, DEFAULT_ORCHESTRATOR_LIMITS.maxExecutors)
        .map((item, idx) => this.parseOrchestratorSelection(item, `executors[${idx}]`));
      const catalog = await this.getOrchestratorCatalog(false);
      const hasWorkspace = body["hasWorkspace"] !== false;
      const normalized = normalizeOrchestratorConfig(
        {
          orchestrator,
          executors,
          strategy: body["strategy"] as OrchestratorConfig["strategy"],
          verificationPolicy: body["verificationPolicy"] as OrchestratorConfig["verificationPolicy"],
          workspaceAccess: body["workspaceAccess"] as OrchestratorConfig["workspaceAccess"],
          maxWaves: typeof body["maxWaves"] === "number" ? body["maxWaves"] : undefined,
          maxParallel: typeof body["maxParallel"] === "number" ? body["maxParallel"] : undefined,
          executionRegime: body["executionRegime"] as OrchestratorConfig["executionRegime"],
          recoveryPolicy: body["recoveryPolicy"] as OrchestratorConfig["recoveryPolicy"],
          hedgePolicy: body["hedgePolicy"] as OrchestratorConfig["hedgePolicy"],
          restartBlastRadiusThreshold:
            typeof body["restartBlastRadiusThreshold"] === "number" ? body["restartBlastRadiusThreshold"] : undefined,
          correlationAware: typeof body["correlationAware"] === "boolean" ? body["correlationAware"] : undefined,
          dependencyAudit: typeof body["dependencyAudit"] === "boolean" ? body["dependencyAudit"] : undefined,
          epochFencing: typeof body["epochFencing"] === "boolean" ? body["epochFencing"] : undefined,
          txnIsolation: body["txnIsolation"] as OrchestratorConfig["txnIsolation"],
          harborPolicy: body["harborPolicy"] as OrchestratorConfig["harborPolicy"],
          harborTestCommand: Array.isArray(body["harborTestCommand"])
            ? body["harborTestCommand"].filter((s): s is string => typeof s === "string")
            : undefined,
          warmMicroLoopMaxTurns:
            typeof body["warmMicroLoopMaxTurns"] === "number" ? body["warmMicroLoopMaxTurns"] : undefined,
          allowUntrustedAcpWrites:
            typeof body["allowUntrustedAcpWrites"] === "boolean" ? body["allowUntrustedAcpWrites"] : undefined,
          maxTotalTokens: typeof body["maxTotalTokens"] === "number" ? body["maxTotalTokens"] : undefined,
          maxCostUsd: typeof body["maxCostUsd"] === "number" ? body["maxCostUsd"] : undefined,
        },
        hasWorkspace,
      );
      const blueprint = compileTeamBlueprint({
        orchestrator: normalized.orchestrator,
        executors: normalized.executors,
        catalog: catalog.models,
        hardware: catalog.hardware,
        strategy: normalized.strategy,
        workspaceAccess: normalized.workspaceAccess,
      });
      this.json(res, 200, { blueprint, config: normalized });
      return true;
    }

    if (method === "GET" && path === "/api/orchestrator/runs") {
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId) {
        throw new HttpError(400, "sessionId is required.");
      }
      this.json(res, 200, { runs: this.orchestratorViews(sessionId) });
      return true;
    }

    if (method === "POST" && path === "/api/orchestrator/runs") {
      const body = await this.readBody(req);
      const commandId = str(body["commandId"])?.trim();
      const sessionId = str(body["sessionId"])?.trim();
      const prompt = str(body["prompt"])?.trim();
      if (!commandId) throw new HttpError(400, "commandId is required.");
      if (!sessionId) throw new HttpError(400, "sessionId is required.");

      const existing = this.store.getOrchestratorRunByCommand(commandId);
      if (existing) {
        if (existing.sessionId !== sessionId) {
          throw new HttpError(409, `commandId ${commandId} already belongs to another thread.`);
        }
        this.json(res, 200, { run: this.orchestratorJobs.view(existing) });
        return true;
      }

      if (!prompt) throw new HttpError(400, "prompt is required.");
      if (prompt.length > DEFAULT_ORCHESTRATOR_LIMITS.maxPromptChars) {
        throw new HttpError(400, `Prompt exceeds maximum length of ${DEFAULT_ORCHESTRATOR_LIMITS.maxPromptChars} characters.`);
      }

      const rawConfig = asRecord(body["config"]) ?? body;
      const orchestrator = this.parseOrchestratorSelection(rawConfig["orchestrator"], "orchestrator");
      const rawExecutors = Array.isArray(rawConfig["executors"]) ? rawConfig["executors"] : [];
      if (rawExecutors.length === 0) {
        throw new HttpError(400, "At least one executor model must be selected.");
      }
      const executors = rawExecutors
        .slice(0, DEFAULT_ORCHESTRATOR_LIMITS.maxExecutors)
        .map((item, idx) => this.parseOrchestratorSelection(item, `executors[${idx}]`));

      const thread = await this.buildOrchestratorThreadContext(sessionId);
      if (!thread) {
        throw new HttpError(404, "Unknown session.");
      }

      if (this.researchJobs.hasLiveRun(sessionId)) {
        throw new HttpError(409, "This thread already has a Deep Research run in progress.");
      }
      for (const prior of this.store.listOrchestratorRuns(sessionId)) {
        if (prior.status !== "queued" && prior.status !== "running") continue;
        if (this.orchestratorJobs.isActive(prior.id)) {
          throw new HttpError(409, "This thread already has an orchestration run in progress.");
        }
        this.orchestratorJobs.markInterrupted(prior, "Previous orchestration run was found without an active job.");
      }

      const catalog = await this.getOrchestratorCatalog(false);
      const config = normalizeOrchestratorConfig(
        {
          orchestrator,
          executors,
          strategy: rawConfig["strategy"] as OrchestratorConfig["strategy"],
          verificationPolicy: rawConfig["verificationPolicy"] as OrchestratorConfig["verificationPolicy"],
          workspaceAccess: rawConfig["workspaceAccess"] as OrchestratorConfig["workspaceAccess"],
          maxWaves: typeof rawConfig["maxWaves"] === "number" ? rawConfig["maxWaves"] : undefined,
          maxParallel: typeof rawConfig["maxParallel"] === "number" ? rawConfig["maxParallel"] : undefined,
          executorTimeoutMs: typeof rawConfig["executorTimeoutMs"] === "number" ? rawConfig["executorTimeoutMs"] : undefined,
          orchestratorTimeoutMs: typeof rawConfig["orchestratorTimeoutMs"] === "number" ? rawConfig["orchestratorTimeoutMs"] : undefined,
          executionRegime: rawConfig["executionRegime"] as OrchestratorConfig["executionRegime"],
          recoveryPolicy: rawConfig["recoveryPolicy"] as OrchestratorConfig["recoveryPolicy"],
          hedgePolicy: rawConfig["hedgePolicy"] as OrchestratorConfig["hedgePolicy"],
          restartBlastRadiusThreshold:
            typeof rawConfig["restartBlastRadiusThreshold"] === "number" ? rawConfig["restartBlastRadiusThreshold"] : undefined,
          correlationAware: typeof rawConfig["correlationAware"] === "boolean" ? rawConfig["correlationAware"] : undefined,
          dependencyAudit: typeof rawConfig["dependencyAudit"] === "boolean" ? rawConfig["dependencyAudit"] : undefined,
          epochFencing: typeof rawConfig["epochFencing"] === "boolean" ? rawConfig["epochFencing"] : undefined,
          txnIsolation: rawConfig["txnIsolation"] as OrchestratorConfig["txnIsolation"],
          harborPolicy: rawConfig["harborPolicy"] as OrchestratorConfig["harborPolicy"],
          harborTestCommand: Array.isArray(rawConfig["harborTestCommand"])
            ? rawConfig["harborTestCommand"].filter((s): s is string => typeof s === "string")
            : undefined,
          warmMicroLoopMaxTurns:
            typeof rawConfig["warmMicroLoopMaxTurns"] === "number" ? rawConfig["warmMicroLoopMaxTurns"] : undefined,
          allowUntrustedAcpWrites:
            typeof rawConfig["allowUntrustedAcpWrites"] === "boolean" ? rawConfig["allowUntrustedAcpWrites"] : undefined,
          maxTotalTokens: typeof rawConfig["maxTotalTokens"] === "number" ? rawConfig["maxTotalTokens"] : undefined,
          maxCostUsd: typeof rawConfig["maxCostUsd"] === "number" ? rawConfig["maxCostUsd"] : undefined,
        },
        thread.hasWorkspace,
      );

      if (Array.isArray(body["initialPremises"])) {
        const ts = nowIso();
        const sanitizedPremises: OrchestratorPremise[] = [];
        for (const rawItem of body["initialPremises"].slice(0, 64)) {
          const rec = asRecord(rawItem);
          if (!rec) continue;
          const id = str(rec["id"])?.trim();
          const kind = str(rec["kind"])?.trim().toLowerCase();
          if (
            !id ||
            (kind !== "evidence" && kind !== "assumption" && kind !== "requirement" && kind !== "permission")
          ) {
            continue;
          }
          const rawStatus = str(rec["status"])?.trim().toLowerCase();
          const status: OrchestratorPremise["status"] =
            rawStatus === "invalidated" || rawStatus === "superseded" || rawStatus === "revoked" ? rawStatus : "valid";
          const version =
            typeof rec["version"] === "number" && Number.isFinite(rec["version"]) && rec["version"] >= 1
              ? Math.trunc(rec["version"])
              : 1;
          const epoch =
            typeof rec["epoch"] === "number" && Number.isFinite(rec["epoch"]) && rec["epoch"] >= 1
              ? Math.trunc(rec["epoch"])
              : 1;
          const label = str(rec["label"])?.trim() || id;
          const digest = str(rec["digest"])?.trim() || `${id}-v${version}`;
          const correlationGroup = str(rec["correlationGroup"])?.trim() || `${kind}:${id}`;
          const updatedAt = str(rec["updatedAt"])?.trim() || ts;
          sanitizedPremises.push({
            id,
            kind,
            label,
            version,
            epoch,
            status,
            digest,
            correlationGroup,
            ...(typeof rec["volatile"] === "boolean" ? { volatile: rec["volatile"] } : {}),
            ...(typeof rec["failurePrior"] === "number" && Number.isFinite(rec["failurePrior"])
              ? { failurePrior: Math.max(0, Math.min(1, rec["failurePrior"])) }
              : {}),
            ...(typeof rec["substitutablePremiseId"] === "string" && rec["substitutablePremiseId"].trim()
              ? { substitutablePremiseId: rec["substitutablePremiseId"].trim() }
              : rec["substitutablePremiseId"] === null
                ? { substitutablePremiseId: null }
                : {}),
            ...(typeof rec["estimatedBlastCostTokens"] === "number" &&
            Number.isFinite(rec["estimatedBlastCostTokens"]) &&
            rec["estimatedBlastCostTokens"] > 0
              ? { estimatedBlastCostTokens: Math.trunc(rec["estimatedBlastCostTokens"]) }
              : {}),
            updatedAt,
          });
        }
        if (sanitizedPremises.length > 0) {
          thread.initialPremises = sanitizedPremises;
        }
      }
      if (asRecord(body["taskProfile"])) {
        thread.taskProfile = body["taskProfile"] as OrchestratorTaskProfile;
      }

      const blueprint = compileTeamBlueprint({
        orchestrator: config.orchestrator,
        executors: config.executors,
        catalog: catalog.models,
        hardware: catalog.hardware,
        strategy: config.strategy,
        workspaceAccess: config.workspaceAccess,
      });

      if (!blueprint.orchestrator.profile.canOrchestrate) {
        throw new HttpError(400, blueprint.orchestrator.profile.orchestratorWarning ?? "Selected lead model cannot orchestrate text waves.");
      }

      const runId = uuidv7();
      const createdAt = nowIso();
      const initialView: OrchestratorRunView = {
        runId,
        sessionId,
        status: "queued",
        phase: "initializing",
        prompt,
        wave: 0,
        maxWaves: config.maxWaves,
        blueprint,
        config,
        waves: [],
        blackboard: [],
        synergiesTriggered: [],
        synthesis: null,
        synthesisPath: null,
        failure: null,
        usage: { ...ZERO_USAGE },
        createdAt,
        startedAt: null,
        endedAt: null,
      };

      const record = this.store.createOrchestratorRun({
        id: runId,
        sessionId,
        commandId,
        prompt,
        config,
        blueprint,
        state: initialView,
        createdAt,
      });
      this.store.updateSession(sessionId, { activityAt: createdAt });
      const run = this.orchestratorJobs.start(record, thread);
      this.json(res, 200, { run });
      return true;
    }

    const runMatch = path.match(/^\/api\/orchestrator\/runs\/([^/]+)(?:\/(stop|events|resume))?$/);
    if (!runMatch) return false;

    const runId = this.segment(runMatch[1] as string);
    const action = runMatch[2];
    const record = this.store.getOrchestratorRun(runId);
    if (!record) {
      throw new HttpError(404, "Unknown orchestration run.");
    }

    if (method === "GET" && !action) {
      this.json(res, 200, { run: this.orchestratorJobs.view(record) });
      return true;
    }

    if (method === "GET" && action === "events") {
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
      const events = this.store.listOrchestratorEvents(runId, Number.isFinite(afterSeq) ? afterSeq : 0);
      const harborRuns = this.store.listOrchestratorHarborRuns(runId);
      this.json(res, 200, { events, harborRuns });
      return true;
    }

    if (method === "POST" && action === "resume") {
      if (this.orchestratorJobs.isActive(runId)) {
        this.json(res, 200, { run: this.orchestratorJobs.view(record) });
        return true;
      }
      if (this.orchestratorJobs.hasLiveRun(record.sessionId)) {
        throw new HttpError(409, "This thread already has an orchestration run in progress.");
      }
      if (record.status !== "interrupted" && record.status !== "partial" && record.status !== "failed") {
        throw new HttpError(409, `Cannot resume orchestration run in status "${record.status}".`);
      }
      const thread = await this.buildOrchestratorThreadContext(record.sessionId);
      if (!thread) {
        throw new HttpError(404, "Unknown session.");
      }
      const resumed = this.orchestratorJobs.resume(record, thread);
      this.json(res, 200, { run: resumed });
      return true;
    }

    if (method === "POST" && action === "events") {
      const body = await this.readBody(req);
      const rawKind = str(body["kind"])?.trim().toLowerCase();
      if (rawKind !== "evidence" && rawKind !== "assumption" && rawKind !== "requirement" && rawKind !== "permission") {
        throw new HttpError(400, 'kind must be one of "evidence", "assumption", "requirement", or "permission".');
      }
      const rawAct = str(body["action"])?.trim().toLowerCase();
      if (rawAct !== "update" && rawAct !== "invalidate" && rawAct !== "revoke" && rawAct !== "add") {
        throw new HttpError(400, 'action must be one of "update", "invalidate", "revoke", or "add".');
      }
      const premiseId = str(body["premiseId"])?.trim();
      const summary = str(body["summary"])?.trim();
      if (!premiseId) throw new HttpError(400, "premiseId is required.");
      if (!summary) throw new HttpError(400, "summary is required.");

      const rawAccess = str(body["newWorkspaceAccess"])?.trim();
      const newWorkspaceAccess: OrchestratorWorkspaceAccess | undefined =
        rawAccess === "read-only" || rawAccess === "workspace-write" || rawAccess === "full" ? rawAccess : undefined;
      const rawScope = str(body["correlationScope"])?.trim();
      const correlationScope: OrchestratorChangeEvent["correlationScope"] | undefined =
        rawScope === "group" || rawScope === "premise-only" ? rawScope : undefined;
      const affectedFiles = Array.isArray(body["affectedFiles"])
        ? body["affectedFiles"].filter((f): f is string => typeof f === "string" && f.trim().length > 0).map((f) => f.trim())
        : undefined;

      const injected = this.orchestratorJobs.injectChange(runId, {
        eventId: str(body["eventId"])?.trim(),
        kind: rawKind,
        premiseId,
        action: rawAct,
        summary,
        ...(str(body["newDigest"])?.trim() ? { newDigest: str(body["newDigest"])!.trim() } : {}),
        ...(str(body["correlationGroup"])?.trim() ? { correlationGroup: str(body["correlationGroup"])!.trim() } : {}),
        ...(correlationScope ? { correlationScope } : {}),
        ...(newWorkspaceAccess ? { newWorkspaceAccess } : {}),
        ...(affectedFiles && affectedFiles.length > 0 ? { affectedFiles } : {}),
      });
      if (!injected) {
        throw new HttpError(409, "Orchestration run is not currently active.");
      }
      this.json(res, 200, { accepted: injected.accepted, event: injected.event, run: injected.view });
      return true;
    }

    if (method === "POST" && action === "stop") {
      const body = await this.readBody(req);
      const writeSynthesis = body["writeSynthesis"] !== false;
      if (!this.orchestratorJobs.stop(runId, writeSynthesis) && !this.orchestratorJobs.isActive(runId)) {
        const stale = this.store.getOrchestratorRun(runId);
        if (stale && (stale.status === "queued" || stale.status === "running")) {
          this.orchestratorJobs.markInterrupted(stale, "Orchestration run was stopped while recorded without an active job.");
        }
      }
      const updated = this.store.getOrchestratorRun(runId) ?? record;
      this.json(res, 200, { run: this.orchestratorJobs.view(updated) });
      return true;
    }

    return false;
  }

  private async managerForSession(targetSessionId: string): Promise<SessionManager> {
    const managedHostInstance = await this.hostForSession(targetSessionId);
    return managedHostInstance.manager;
  }

  private async runningHostOf(accountId: string, providerId: ProviderId = "muse"): Promise<ManagedHost | null> {
    await this.restartChain;
    const activeHosts = () =>
      [...this.hosts.values()].filter((h) => h.providerId === providerId && h.accountId === accountId);
    if (activeHosts().length === 0) {
      return null;
    }
    if (providerId === "muse") {
      try {
        await this.profiles.getProfile(accountId);
      } catch (profileErr) {
        throw this.accountError(profileErr);
      }
    } else if (!this.store.getProviderAccount(accountId)) {
      throw new HttpError(400, `Unknown provider account "${accountId}".`);
    }

    const currentActive = activeHosts();
    const defaultHostKey = this.hostKey("", accountId, providerId);
    return currentActive.find((h) => h.key === defaultHostKey) ?? currentActive[0] ?? null;
  }

  private async hostForSession(targetSessionId: string): Promise<ManagedHost> {
    const existingKey = this.sessionHosts.get(targetSessionId);
    const loadedHost = existingKey ? this.hosts.get(existingKey) : undefined;
    if (loadedHost) {
      return loadedHost;
    }
    const sessionMatch = this.store.findSession(targetSessionId);
    const resolvedProvider = this.normalizeProviderId(sessionMatch?.session.providerId);
    const savedPosture = sessionMatch?.session.hostPosture;
    const hostPosture: HostPosture =
      resolvedProvider === "api" || !savedPosture
        ? "coding"
        : resolvedProvider !== "muse" && savedPosture === "voice"
          ? "coding"
          : savedPosture;
    return this.hostFor(
      sessionMatch?.cwd ?? "",
      sessionMatch?.session.accountId ?? null,
      resolvedProvider,
      hostPosture,
    );
  }

  private mayLoadUnloaded(targetSessionId: string, candidateHost: ManagedHost): boolean {
    const mappedHostKey = this.sessionHosts.get(targetSessionId);
    if (mappedHostKey !== undefined && mappedHostKey !== candidateHost.key && this.hosts.has(mappedHostKey)) {
      const hostMismatched = false;
      return hostMismatched;
    }
    return !this.isBusy(targetSessionId);
  }

  private async hostFor(
    workspaceCwd: string,
    targetAccountId: string | null = null,
    targetProviderId: ProviderId = "muse",
    targetPosture: HostPosture = "coding",
  ): Promise<ManagedHost> {
    const effectivePosture: HostPosture =
      targetProviderId === "api"
        ? "coding"
        : targetProviderId === "muse"
          ? targetPosture
          : targetPosture === "orchestrator-ro" || targetPosture === "orchestrator-rw"
            ? targetPosture
            : "coding";
    if (targetProviderId === "muse") {
      await this.ensureLinuxMuseStorage(targetAccountId);
      await this.museRuntime();
    }

    if (this.restartChain) {
      await this.restartChain;
    }

    if (this.closed) {
      throw new HttpError(503, "Ancilla is shutting down.");
    }

    const hostRegistrationKey = this.hostKey(workspaceCwd, targetAccountId, targetProviderId, effectivePosture);
    const currentHost = this.hosts.get(hostRegistrationKey);
    if (currentHost) {
      return currentHost;
    }

    const existingStartup = this.starting.get(hostRegistrationKey);
    if (existingStartup) {
      return existingStartup;
    }

    const lifecycleToken: StartToken = { handle: null, abandoned: false, closing: false };
    const startupPromise =
      targetProviderId === "muse"
        ? this.spawnHost(hostRegistrationKey, workspaceCwd, targetAccountId, lifecycleToken, effectivePosture)
        : this.spawnProviderHost(
            hostRegistrationKey,
            workspaceCwd,
            targetAccountId,
            targetProviderId,
            lifecycleToken,
            effectivePosture,
          );

    this.starting.set(hostRegistrationKey, startupPromise);
    this.startTokens.set(hostRegistrationKey, lifecycleToken);
    try {
      return await startupPromise;
    } finally {
      if (this.starting.get(hostRegistrationKey) === startupPromise) {
        this.starting.delete(hostRegistrationKey);
      }
      if (this.startTokens.get(hostRegistrationKey) === lifecycleToken) {
        this.startTokens.delete(hostRegistrationKey);
      }
    }
  }

  private async spawnHost(
    hostKeyStr: string,
    workspaceCwd: string,
    profileAccountId: string | null,
    startTokenObj: StartToken,
    hostPosture: HostPosture = "coding",
  ): Promise<ManagedHost> {
    const quotaGen = profileAccountId ? this.quotaAccountGenerations.get(profileAccountId) ?? 0 : 0;
    const isVoicePosture = hostPosture === "voice";
    const isOrchestratorPosture = hostPosture === "orchestrator-ro" || hostPosture === "orchestrator-rw";
    const extraFlagsActive = isVoicePosture
      ? !this.voiceExtraFlagsUnsupported
      : isOrchestratorPosture
        ? !this.orchestratorExtraFlagsUnsupported
        : false;
    let serveTargetConfig = await this.serveTargetFor(workspaceCwd, profileAccountId, hostPosture, !extraFlagsActive);
    if (profileAccountId) {
      this.removedQuotaAccounts.delete(profileAccountId);
    }

    let quotaScopeVal = await this.quotaCacheScope(profileAccountId);
    if (!quotaScopeVal && (await this.readsWslLogin(profileAccountId))) {
      this.wslHomes.forgetFailure(this.wslDistro());
      quotaScopeVal = await this.quotaCacheScope(profileAccountId);
    }

    this.assertStartWanted(startTokenObj, "Muse");
    let hostProcessHandle = this.options.hostFactory(serveTargetConfig);
    startTokenObj.handle = hostProcessHandle;

    let initResultData: { fingerprintWarning?: unknown; initializeResult?: unknown } | null;
    try {
      initResultData = (await hostProcessHandle.start(ANCILLA_VERSION)) as typeof initResultData;
    } catch (startErr) {
      if (
        (isVoicePosture || isOrchestratorPosture) &&
        extraFlagsActive &&
        !(startErr instanceof HostStartTimeoutError) &&
        !startTokenObj.abandoned &&
        !this.closed
      ) {
        startTokenObj.handle = null;
        closeInBackground(hostProcessHandle);
        const errMsg = startErr instanceof Error ? startErr.message : String(startErr);
        this.log(`${hostPosture} host rejected extended CLI flags (${errMsg}); retrying with degraded flags`);

        serveTargetConfig = await this.serveTargetFor(workspaceCwd, profileAccountId, hostPosture, true);
        this.assertStartWanted(startTokenObj, "Muse");
        hostProcessHandle = this.options.hostFactory(serveTargetConfig);
        startTokenObj.handle = hostProcessHandle;
        try {
          initResultData = (await hostProcessHandle.start(ANCILLA_VERSION)) as typeof initResultData;
          if (isVoicePosture) {
            this.voiceExtraFlagsUnsupported = true;
          } else {
            this.orchestratorExtraFlagsUnsupported = true;
          }
        } catch (degradedErr) {
          if (!startTokenObj.closing) {
            startTokenObj.closing = true;
            closeInBackground(hostProcessHandle);
          }
          this.assertStartWanted(startTokenObj, "Muse");
          this.lastHostError = degradedErr instanceof Error ? degradedErr.message : String(degradedErr);
          this.emit("ancilla", { type: "host", key: hostKeyStr, providerId: "muse", providerName: "Muse", state: "failed", message: this.lastHostError });
          if (degradedErr instanceof HostStartTimeoutError) {
            throw new HttpError(
              504,
              `Could not start Muse: ${this.lastHostError} The limit is ${HOST_START_TIMEOUT_ENV} (or "hostStartTimeoutMs" in runtime.json), in milliseconds; 0 turns it off.`,
            );
          }
          throw new HttpError(502, `Could not start Muse: ${this.lastHostError}`);
        }
      } else {
        this.assertStartWanted(startTokenObj, "Muse");
        this.lastHostError = startErr instanceof Error ? startErr.message : String(startErr);
        this.emit("ancilla", { type: "host", key: hostKeyStr, providerId: "muse", providerName: "Muse", state: "failed", message: this.lastHostError });
        if (startErr instanceof HostStartTimeoutError) {
          throw new HttpError(
            504,
            `Could not start Muse: ${this.lastHostError} The limit is ${HOST_START_TIMEOUT_ENV} (or "hostStartTimeoutMs" in runtime.json), in milliseconds; 0 turns it off.`,
          );
        }
        throw new HttpError(502, `Could not start Muse: ${this.lastHostError}`);
      }
    }

    if (startTokenObj.abandoned || this.closed) {
      if (!startTokenObj.closing) {
        startTokenObj.closing = true;
        closeInBackground(hostProcessHandle);
      }
      this.assertStartWanted(startTokenObj, "Muse");
    }

    this.lastHostError = null;
    this.fingerprints.set(hostKeyStr, initResultData?.fingerprintWarning ?? null);

    const sessionManagerInstance = new SessionManager(hostProcessHandle.connection, {
      providerId: "muse",
      capabilities: hostProcessHandle.capabilities ?? capabilitiesForProvider("muse"),
    });

    sessionManagerInstance.onNotification((notif) => {
      if (notif.method === "usage/changed" && this.hosts.get(hostKeyStr)?.handle !== hostProcessHandle) {
        return;
      }
      this.forward(hostKeyStr, notif, hostProcessHandle);
    });

    const hasProtocolReporter = sessionManagerInstance.onProtocolError((protoErr) => {
      this.protocolErrors += 1;
      this.lastProtocolError = protoErr instanceof Error ? protoErr.message : String(protoErr);
      this.log(`protocol error on host ${hostKeyStr}: ${this.lastProtocolError}`);
    });
    if (!hasProtocolReporter) {
      this.log(`host ${hostKeyStr} cannot report protocol errors; dropped frames stay invisible`);
    }

    const initRecordObj = asRecord(initResultData?.initializeResult);
    const serverDetails = asRecord(initRecordObj?.["serverInfo"]);
    const managedHostRecord: ManagedHost = {
      quotaCacheScope: quotaScopeVal,
      quotaAccountGeneration: quotaGen,
      key: hostKeyStr,
      providerId: "muse",
      accountId: profileAccountId,
      target: serveTargetConfig,
      handle: hostProcessHandle,
      manager: sessionManagerInstance,
      serverVersion: serverDetails ? str(serverDetails["version"]) : null,
      museHome: str(initRecordObj?.["museHome"]),
      startedAt: nowIso(),
    };

    hostProcessHandle.onExit?.((exitData) => this.hostExited(managedHostRecord, exitData));
    this.hosts.set(hostKeyStr, managedHostRecord);
    return managedHostRecord;
  }

  private assertStartWanted(tokenCandidate: StartToken, providerLabel = "provider"): void {
    if (this.closed) {
      throw new HttpError(503, "Ancilla is shutting down.");
    }
    if (tokenCandidate.abandoned) {
      throw new HttpError(503, `The ${providerLabel} host was restarted while it was starting. Try again.`);
    }
  }

  private hostExited(managedHostInst: ManagedHost, exitInfo: HostExit): void {
    if (this.hosts.get(managedHostInst.key) !== managedHostInst) {
      return;
    }
    const providerName = this.hostProviderName(managedHostInst.providerId);
    const stderrTail = managedHostInst.handle.recentStderr?.trim();
    const exitMsg =
      exitInfo.reason === "connection-ended"
        ? `The connection to the ${providerName} host ended while the host was still running, so it was closed.${stderrTail ? ` ${stderrTail}` : ""}`
        : `The ${providerName} host exited (${exitInfo.code ?? exitInfo.signal ?? "unknown"}).${stderrTail ? ` ${stderrTail}` : ""}`;

    this.hostExits += 1;
    this.lastHostExitAt = nowIso();
    this.lastHostError = exitMsg;
    this.emit("ancilla", {
      type: "host",
      key: managedHostInst.key,
      providerId: managedHostInst.providerId,
      providerName,
      state: "exited",
      message: exitMsg,
    });
    this.forgetHost(managedHostInst, exitMsg);
  }

  private forgetHost(managedHostInst: ManagedHost, terminationReason: string): void {
    this.hosts.delete(managedHostInst.key);
    const affectedSessionIds = new Set<string>();

    for (const [sId, hKey] of this.sessionHosts) {
      if (hKey !== managedHostInst.key) {
        continue;
      }
      this.sessionHosts.delete(sId);
      this.effortApplied.delete(sId);
      this.approvalModeApplied.delete(sId);
      this.modelTrials.delete(sId);
      affectedSessionIds.add(sId);
    }

    for (const [sId, liveStateObj] of this.live) {
      if (liveStateObj.turnHost === managedHostInst.key) {
        affectedSessionIds.add(sId);
      }
    }

    for (const sId of affectedSessionIds) {
      const activeLive = this.live.get(sId);
      if (!activeLive) {
        continue;
      }
      activeLive.activityRevision += 1;
      if (activeLive.turnHost === managedHostInst.key) {
        activeLive.turnHost = null;
      }
      if (activeLive.activeTurnId || activeLive.pendingApprovals.size || activeLive.pendingInputs.size) {
        const terminatedTurnId = activeLive.activeTurnId;
        activeLive.activeTurnId = null;
        activeLive.turnStartedAt = null;
        activeLive.turnHost = null;
        activeLive.pendingApprovals.clear();
        activeLive.pendingApprovalDetails.clear();
        activeLive.pendingInputs.clear();
        activeLive.lastTerminal = "failed";
        activeLive.lastError = terminationReason;
        if (terminatedTurnId) {
          this.recordTurnEnd(sId, terminatedTurnId, "failed");
        }
        this.emitStatus(sId);
      }
    }

    for (const sId of affectedSessionIds) {
      this.notifySessionClosed(sId, terminationReason);
    }
  }

  private notifySessionClosed(targetSessionId: string, closureReason: string): void {
    const activeListeners = this.sessionListeners.get(targetSessionId);
    if (!activeListeners) {
      return;
    }
    for (const listenerFn of [...activeListeners]) {
      try {
        listenerFn("session/closed", { sessionId: targetSessionId, reason: "hostGone", message: closureReason });
      } catch (listenerErr) {
        const errDetail = listenerErr instanceof Error ? listenerErr.message : String(listenerErr);
        this.log(`session listener (session/closed) threw: ${errDetail}`);
      }
    }
  }

  private async restartHosts(
    notificationMessage?: string | ((providerName: string) => string),
  ): Promise<void> {
    await this.settleStarts();
    await Promise.all(
      [...this.hosts.values()].map(async (managed) => {
        const providerName = this.hostProviderName(managed.providerId);
        const message =
          typeof notificationMessage === "function"
            ? notificationMessage(providerName)
            : (notificationMessage ?? `The ${providerName} host restarted to apply a settings change.`);
        await this.closeHost(managed);
        this.forgetHost(managed, message);
        this.emit("ancilla", {
          type: "host",
          key: managed.key,
          providerId: managed.providerId,
          providerName,
          state: "restarted",
          message,
        });
      }),
    );
  }

  private async accountList(): Promise<Record<string, unknown>[]> {
    const profileRecords = await this.profiles.listProfiles();
    const accountListPromises = profileRecords.map(async (prof) => {
      const accountIdentity = await this.profiles.identityOf(prof);
      const accountInfo = {
        id: prof.id,
        name: prof.name,
        hasLogin: accountIdentity.hasLogin,
        email: accountIdentity.email,
        lastUsedAt: prof.lastUsedAt,
      };
      return accountInfo;
    });
    return await Promise.all(accountListPromises);
  }

  private async defaultLoginIdentity(): Promise<{ hasLogin: boolean | null; email: string | null }> {
    if (process.env["MUSE_AUTH_PATH"]) {
      return { hasLogin: null, email: null };
    }
    if ((await this.museRuntime()) === "wsl") {
      return this.wslLoginIdentity();
    }
    try {
      const defaultProf = {
        id: "default",
        name: "Default login",
        createdAt: "",
        lastUsedAt: null,
        roots: {
          config: process.env["XDG_CONFIG_HOME"] || join(this.options.home, ".config"),
          data: "",
        },
      };
      const ident = await this.profiles.identityOf(defaultProf);
      return {
        hasLogin: ident.hasLogin ? true : this.options.platform === "darwin" ? null : false,
        email: ident.email,
      };
    } catch {
      return { hasLogin: null, email: null };
    }
  }

  private async wslLoginIdentity(): Promise<{ hasLogin: boolean | null; email: string | null }> {
    const unknownIdentity = { hasLogin: null, email: null };
    if (!(await this.readsWslLogin(null))) {
      return unknownIdentity;
    }
    return this.wslUnit(
      "identity",
      async () => {
        try {
          const authFilePath = await this.wslQuotaAuthPath(null);
          return authFilePath ? (await loginIdentity(authFilePath)) ?? unknownIdentity : unknownIdentity;
        } catch {
          return unknownIdentity;
        }
      },
      () => unknownIdentity,
    );
  }

  private accountError(err: unknown): HttpError {
    if (err instanceof ProfileError) {
      if (err.code === "profile_exists") {
        return new HttpError(409, err.message);
      }
      return new HttpError(400, err.message);
    }
    return new HttpError(500, err instanceof Error ? err.message : String(err));
  }

  private async runLogin(
    profileIdStr: string,
    targetProfile: Profile | null,
    startGeneration: number,
  ): Promise<{ url: string; code: string | null; loginId: string }> {
    await this.ensureLinuxMuseStorage(targetProfile?.id ?? null);
    const plannedLoginCmd = targetProfile
      ? this.profiles.loginCommand(targetProfile)
      : { command: "muse", args: ["login"], env: {} };
    const runtimePref = await this.museRuntime();
    const resolvedMuseBinary =
      plannedLoginCmd.command === "muse"
        ? (await this.cliMusePath()) ?? plannedLoginCmd.command
        : plannedLoginCmd.command;

    const plannedCli = planMuseCli({
      platform: this.options.platform,
      runtime: runtimePref,
      distro: this.wslDistro(),
      musePath: resolvedMuseBinary,
      args: plannedLoginCmd.args,
    });

    const loginEnvVars: Record<string, string> =
      this.options.platform === "win32" && runtimePref === "wsl"
        ? wslSpawnEnv(
            { ...process.env, ...plannedLoginCmd.env },
            this.wslEnvWithout(plannedLoginCmd.env),
            targetProfile ? PROFILE_WSLENV : [],
          )
        : Object.fromEntries(
            Object.entries({ ...process.env, ...plannedLoginCmd.env }).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          );

    if (this.options.platform === "linux") {
      loginEnvVars["HOME"] = this.options.home;
    }

    if (this.closed || this.loginStartGenerations.get(profileIdStr) !== startGeneration) {
      throw new HttpError(409, "A newer sign-in request replaced this one. Use the latest sign-in code.");
    }

    const runningChild = this.loginChildren.get(profileIdStr);
    if (runningChild) {
      runningChild.kill();
      this.loginChildren.delete(profileIdStr);
    }

    if (runtimePref === "native") {
      const relInfo = this.releaseInfoFor(resolvedMuseBinary);
      if (relInfo) {
        loginEnvVars["MUSE_RELEASE_INFO"] = relInfo;
      }
    }

    const attemptState = {
      loginId: randomUUID(),
      status: "waiting" as "waiting" | "done" | "error",
      message: undefined as string | undefined,
    };
    this.loginAttempts.set(profileIdStr, attemptState);

    let spawnedChild: LoginChild;
    try {
      spawnedChild = this.options.loginSpawn(plannedCli.command, plannedCli.args, { env: loginEnvVars });
    } catch {
      attemptState.status = "error";
      attemptState.message =
        "Muse could not start sign-in. Check that Muse is installed in the selected runtime, then try again.";
      throw new HttpError(503, attemptState.message);
    }

    this.loginChildren.set(profileIdStr, spawnedChild);

    return new Promise((resolvePromise, rejectPromise) => {
      let isSettled = false;
      let outputBuffer = "";
      let postCompletionTimer: ReturnType<typeof setTimeout> | null = null;

      const markFailure = (failureDetail: string) => {
        if (attemptState.status === "waiting") {
          attemptState.status = "error";
          attemptState.message = failureDetail;
        }
      };

      const loginTimeoutTimer = setTimeout(() => {
        if (isSettled) {
          return;
        }
        isSettled = true;
        markFailure("Muse did not provide a sign-in link within 30 seconds. Check your connection, then try again.");
        spawnedChild.kill();
        if (this.loginChildren.get(profileIdStr) === spawnedChild) {
          this.loginChildren.delete(profileIdStr);
        }
        rejectPromise(new HttpError(504, attemptState.message as string));
      }, LOGIN_TIMEOUT_MS);

      const handleDataChunk = (chunkData: unknown) => {
        if (isSettled) {
          return;
        }
        outputBuffer = (outputBuffer + String(chunkData)).slice(-32_768);
        const parsedResult = parseLoginOutput(outputBuffer);
        if (parsedResult.url) {
          isSettled = true;
          clearTimeout(loginTimeoutTimer);
          postCompletionTimer = setTimeout(() => {
            if (this.loginChildren.get(profileIdStr) === spawnedChild) {
              spawnedChild.kill();
              this.loginChildren.delete(profileIdStr);
            }
          }, LOGIN_COMPLETE_TIMEOUT_MS);
          postCompletionTimer.unref();
          resolvePromise({
            url: parsedResult.url,
            code: parsedResult.code,
            loginId: attemptState.loginId,
          });
        }
      };

      spawnedChild.stdout.on("data", handleDataChunk);
      spawnedChild.stderr.on("data", handleDataChunk);

      spawnedChild.on("close", (exitCodeNum) => {
        if (postCompletionTimer) {
          clearTimeout(postCompletionTimer);
        }
        clearTimeout(loginTimeoutTimer);
        if (this.loginChildren.get(profileIdStr) === spawnedChild) {
          this.loginChildren.delete(profileIdStr);
        }
        if (isSettled && exitCodeNum === 0 && attemptState.status === "waiting") {
          attemptState.status = "done";
          void this.onLoginCompleted("muse", targetProfile?.id ?? null);
        } else {
          markFailure(
            "Muse ended sign-in before it was confirmed. Start again and approve the new code in your browser.",
          );
        }
        if (!isSettled) {
          isSettled = true;
          rejectPromise(new HttpError(504, attemptState.message ?? "Muse did not return a sign-in link."));
        }
      });

      spawnedChild.on("error", () => {
        if (postCompletionTimer) {
          clearTimeout(postCompletionTimer);
        }
        clearTimeout(loginTimeoutTimer);
        if (this.loginChildren.get(profileIdStr) === spawnedChild) {
          this.loginChildren.delete(profileIdStr);
        }
        markFailure("Muse process could not be run. Check that Muse is installed, then try again.");
        if (!isSettled) {
          isSettled = true;
          rejectPromise(new HttpError(503, attemptState.message as string));
        }
      });
    });
  }

  private async serveTargetFor(
    workspaceDir: string,
    profileAccountId: string | null = null,
    hostPosture: HostPosture = "coding",
    degradeVoiceFlags = false,
  ): Promise<ServeTarget> {
    let profileEnvMap: Record<string, string> | null = null;
    if (profileAccountId) {
      let prof;
      try {
        prof = await this.profiles.getProfile(profileAccountId);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : `Unknown account "${profileAccountId}".`);
      }
      profileEnvMap = this.profiles.envFor(prof);
    }

    const sandboxIsDisabled = hostPosture === "coding" && Boolean(this.store.getSandboxSettings().disabled);
    const yoloEnabled = hostPosture === "coding" && this.store.getYoloSettings().enabled;
    const disableRemindersCfg =
      'runtime_capabilities={"plugin:tbh-reminders:reminder:memory-reminder":{"enabled":false},"plugin:tbh-reminders:reminder:skill-reminder":{"enabled":false},"plugin:tbh-reminders:reminder:goal-reminder":{"enabled":false},"plugin:tbh-reminders:reminder:todo-reminder":{"enabled":false},"plugin:tbh-reminders:reminder:scope-reminder":{"enabled":false},"plugin:tbh-reminders:reminder:verify-reminder":{"enabled":false}}';
    let extraArgsList: readonly string[] = [];
    if (hostPosture === "voice" && !degradeVoiceFlags && !this.voiceExtraFlagsUnsupported) {
      extraArgsList = [
        "--preset",
        "empty",
        "--disable-write",
        "--disable-shell",
        "--disable-request-user-input",
        "-c",
        disableRemindersCfg,
      ];
    } else if (hostPosture === "orchestrator-ro") {
      extraArgsList =
        !degradeVoiceFlags && !this.orchestratorExtraFlagsUnsupported
          ? [
              "--preset",
              "empty",
              "--disable-write",
              "--disable-shell",
              "--disable-request-user-input",
              "--sandbox-network",
              "restricted",
              "--no-session-log",
              "-c",
              disableRemindersCfg,
            ]
          : ["--preset", "empty", "--disable-write", "--disable-shell", "--disable-request-user-input"];
    } else if (hostPosture === "orchestrator-rw") {
      extraArgsList =
        !degradeVoiceFlags && !this.orchestratorExtraFlagsUnsupported
          ? ["--disable-request-user-input", "--sandbox-network", "restricted", "--no-session-log", "-c", disableRemindersCfg]
          : ["--disable-request-user-input"];
    }

    const constructedServeArgs = [
      "serve",
      ...(sandboxIsDisabled || yoloEnabled ? ["--disable-sandbox"] : []),
      ...(yoloEnabled ? ["--trust-workspace"] : []),
      ...extraArgsList,
    ];

    const isNonWinPlatform = this.options.platform !== "win32";
    if (isNonWinPlatform) {
      const nonWinConfig = {
        command: (await this.cliMusePath()) ?? "muse",
        args: constructedServeArgs,
        cwd: workspaceDir || process.cwd(),
        ...(profileEnvMap || this.options.platform === "linux"
          ? { env: { ...process.env, HOME: this.options.home, ...(profileEnvMap ?? {}) } }
          : {}),
      };
      return nonWinConfig;
    }

    const activeRuntime = await this.museRuntime();
    let museBinaryPath = this.options.musePath ?? null;
    if (!museBinaryPath || (!museBinaryPath.includes("/") && !museBinaryPath.includes("\\"))) {
      const probeResult = await this.environment(false);
      museBinaryPath = probeResult.musePath;
    }

    if (activeRuntime === "native") {
      if (!museBinaryPath) {
        throw new HttpError(
          503,
          "Muse for Windows is not installed. Install it using the official instructions at https://dev.meta.ai/.",
        );
      }
      const releaseInfoString = this.releaseInfoFor(museBinaryPath);
      const winNativeConfig = {
        command: museBinaryPath,
        args: constructedServeArgs,
        cwd: this.spawnCwdFor(workspaceDir) || process.cwd(),
        ...(releaseInfoString || profileEnvMap
          ? {
              env: {
                ...process.env,
                ...(releaseInfoString ? { MUSE_RELEASE_INFO: releaseInfoString } : {}),
                ...(profileEnvMap ?? {}),
              },
            }
          : {}),
      };
      return winNativeConfig;
    }

    const targetWslDistroName = this.wslDistro();
    const plannedServeObj = planServe({
      platform: "win32",
      distro: targetWslDistroName,
      musePath: museBinaryPath,
      cwd: this.spawnCwdFor(workspaceDir),
      sandboxDisabled: sandboxIsDisabled,
      yoloEnabled,
      ...(extraArgsList.length > 0 ? { extraServeArgs: extraArgsList } : {}),
    });

    const wslEnvVars = profileEnvMap ? this.wslEnvFor(profileEnvMap, PROFILE_WSLENV) : this.wslEnvFor();
    return {
      command: plannedServeObj.command,
      args: plannedServeObj.args,
      cwd: plannedServeObj.cwd,
      ...(wslEnvVars ? { env: wslEnvVars } : {}),
    };
  }

  private releaseInfoFor(binaryPath: string): string | null {
    const matchedVersion = /muse-bin-(.+)\.exe$/i.exec(win32.basename(binaryPath))?.[1] ?? null;
    return matchedVersion
      ? nativeReleaseInfo({ binary: binaryPath, dir: win32.dirname(binaryPath), version: matchedVersion, launcher: null })
      : null;
  }
  private forward(
    hostIdentifier: string,
    rawNotice: { method: string; params?: unknown; emittedAtMs?: number },
    originHandle?: HostHandle,
  ): void {
    if (this.storeClosed) {
      return;
    }
    try {
      const isRetiredHost = originHandle !== undefined && this.hosts.get(hostIdentifier)?.handle !== originHandle;
      const payloadMap = asRecord(rawNotice.params) ?? {};

      if (rawNotice.method === "usage/changed") {
        const parsedUsage = parseSubscriptionUsage(payloadMap);
        const hostEntry = this.hosts.get(hostIdentifier);
        if (!hostEntry) {
          return;
        }

        if (hostEntry.providerId !== "muse") {
          if (parsedUsage) {
            const providerCompositeKey = `${hostEntry.providerId}::${hostEntry.accountId ?? "default"}`;
            const prev = this.providerUsageByKey.get(providerCompositeKey);
            if (!prev || parsedUsage.observedAtMs >= prev.observedAtMs) {
              this.providerUsageByKey.set(providerCompositeKey, parsedUsage);
              if (hostEntry.quotaCacheScope) {
                this.store.setSubscriptionUsage(hostEntry.quotaCacheScope, parsedUsage);
              }
              this.emit("ancilla", {
                type: "provider-usage",
                providerId: hostEntry.providerId,
                accountId: hostEntry.accountId,
                usage: parsedUsage,
              });
            }
          }
          return;
        }

        if (!this.isCurrentQuotaHost(hostEntry)) {
          return;
        }

        const quotaAccount = hostEntry.accountId;
        if (!this.quotaScopes.has(quotaAccount) || this.quotaScopes.get(quotaAccount) === hostEntry.quotaCacheScope) {
          this.observeUsage(parsedUsage, quotaAccount, "runtime", hostEntry.quotaCacheScope);
        }
        return;
      }

      const wireEvent = toWireEvent(rawNotice.method, payloadMap, rawNotice.emittedAtMs);
      if (!wireEvent) {
        const previousDropCount = this.unroutedByMethod.get(rawNotice.method) ?? 0;
        this.unroutedByMethod.set(rawNotice.method, previousDropCount + 1);
        return;
      }

      if (!isRetiredHost) {
        this.sessionHosts.set(wireEvent.sessionId, hostIdentifier);
      }

      this.noteNotification(wireEvent.sessionId, rawNotice.method);

      const activeSessionListeners = this.sessionListeners.get(wireEvent.sessionId);
      if (activeSessionListeners) {
        for (const sessionCallback of [...activeSessionListeners]) {
          try {
            sessionCallback(rawNotice.method, payloadMap);
          } catch (callbackErr) {
            const failureDetail = callbackErr instanceof Error ? callbackErr.message : String(callbackErr);
            this.log(`session listener (${rawNotice.method}) threw: ${failureDetail}`);
          }
        }
      }

      this.track(wireEvent.sessionId, rawNotice.method, payloadMap, hostIdentifier, isRetiredHost);
      this.emit("ancilla", wireEvent);
    } catch (forwardErr) {
      this.forwardFailures += 1;
      const errDescription = forwardErr instanceof Error ? forwardErr.message : String(forwardErr);
      this.lastForwardFailure = `${rawNotice.method}: ${errDescription}`;
      this.log(`forward(${rawNotice.method}) threw: ${this.lastForwardFailure}`);
    }
  }

  /**
   * Tracks inbound telemetry heartbeat timestamps and frequency per method per session.
   */
  private noteNotification(sessionIdentifier: string, methodName: string): void {
    let telemetryRecord = this.notifyStats.get(sessionIdentifier);
    if (!telemetryRecord) {
      const statsLimitReached = this.notifyStats.size >= NOTIFY_STATS_LIMIT;
      if (statsLimitReached) {
        const oldestEntry = this.notifyStats.keys().next();
        if (!oldestEntry.done) {
          this.notifyStats.delete(oldestEntry.value);
        }
      }
      telemetryRecord = { lastAt: 0, count: 0, byMethod: {} };
      this.notifyStats.set(sessionIdentifier, telemetryRecord);
    }
    telemetryRecord.lastAt = Date.now();
    telemetryRecord.count += 1;
    telemetryRecord.byMethod[methodName] = (telemetryRecord.byMethod[methodName] ?? 0) + 1;
  }

  /**
   * Diagnostic log to process.stderr with UTC timestamp and prefix.
   */
  private log(logMessage: string): void {
    process.stderr.write(`[ancilla] ${new Date().toISOString()} ${logMessage}\n`);
  }

  /**
   * Central telemetry tracker updating live in-memory session states from Muse notification events.
   */
  private track(
    sessionIdentifier: string,
    eventName: string,
    payload: Record<string, unknown>,
    hostIdentifier: string | null = null,
    isRetiredHost = false,
  ): void {
    const liveSession = this.liveFor(sessionIdentifier);
    if (!isRetiredHost) {
      liveSession.lastEventAt = Date.now();
    }

    if (eventName === "turn/started") {
      const prospectiveTurnId = str(payload["turnId"]);
      if (isRetiredHost || (prospectiveTurnId !== null && this.turnFinished(sessionIdentifier, prospectiveTurnId))) {
        return;
      }
    }

    if (
      eventName === "approval/requested" ||
      eventName === "approval/resolved" ||
      eventName === "userInput/requested" ||
      eventName === "userInput/settled" ||
      eventName === "session/statusChanged"
    ) {
      liveSession.activityRevision += 1;
    }

    let hasStateChanged = false;
    const itemRecord = asRecord(payload["item"]);
    const candidateTurnId = str(itemRecord?.["turnId"]) ?? str(payload["turnId"]);
    const isProgressForActiveTurn =
      candidateTurnId !== null &&
      (candidateTurnId === liveSession.activeTurnId ||
        (eventName === "turn/started" && liveSession.activeTurnId === null));

    const hasDurableCoordinates = str(payload["viewCursor"]) !== null && asRecord(payload["sourceRange"]) !== null;
    const isDurableTurnOrItemProgress =
      isProgressForActiveTurn &&
      hasDurableCoordinates &&
      (eventName === "turn/started" ||
        eventName === "turn/completed" ||
        ((eventName === "item/started" || eventName === "item/updated" || eventName === "item/completed") &&
          str(itemRecord?.["itemId"]) !== null));

    if (isDurableTurnOrItemProgress) {
      liveSession.activityRevision += 1;
      if (liveSession.viewHealth !== null) {
        liveSession.viewHealth = null;
        hasStateChanged = true;
      }
    } else if (
      hasDurableCoordinates &&
      liveSession.activeTurnId === null &&
      liveSession.viewHealth !== null &&
      eventName !== "session/viewHealthChanged"
    ) {
      liveSession.activityRevision += 1;
      liveSession.viewHealth = null;
      hasStateChanged = true;
    }

    if (eventName === "turn/completed" || eventName === "item/completed" || eventName === "item/updated") {
      this.noteRenameBreakage(hostIdentifier, payload);
    }

    switch (eventName) {
      case "turn/started": {
        liveSession.activityRevision += 1;
        liveSession.activeTurnId = str(payload["turnId"]);
        liveSession.turnStartedAt = nowIso();
        liveSession.turnHost = hostIdentifier;
        liveSession.lastError = null;
        liveSession.lastTerminal = null;
        liveSession.completedToolCalls = 0;
        liveSession.failedToolCalls = 0;
        hasStateChanged = true;

        const currentTurnIdentifier = str(payload["turnId"]);
        if (currentTurnIdentifier) {
          this.recordTurnStart(sessionIdentifier, currentTurnIdentifier);
        }
        this.wake(sessionIdentifier);
        break;
      }

      case "turn/completed": {
        liveSession.activityRevision += 1;
        const finishedTurnId = str(payload["turnId"]);
        const terminalStatus = str(payload["terminal"]) ?? "completed";
        const isForeignTurnCompletion =
          liveSession.activeTurnId !== null && liveSession.activeTurnId !== finishedTurnId;

        if (!isForeignTurnCompletion) {
          liveSession.activeTurnId = null;
          liveSession.turnStartedAt = null;
          liveSession.turnHost = null;
          liveSession.lastTerminal = terminalStatus;
          liveSession.lastError =
            terminalStatus === "failed"
              ? (str(asRecord(payload["error"])?.["message"]) ?? "The turn failed.")
              : null;
          hasStateChanged = true;
        }

        if (finishedTurnId) {
          this.recordTurnEnd(sessionIdentifier, finishedTurnId, terminalStatus);
        }

        if (!this.isResearchSession(sessionIdentifier)) {
          this.notifySessionsChange();
        }
        break;
      }

      case "session/viewHealthChanged": {
        if (payload["health"] === "unavailable") {
          liveSession.activityRevision += 1;
          liveSession.viewHealth = { status: "unavailable", reason: str(payload["noneReason"]) };
          hasStateChanged = true;
        } else if (liveSession.viewHealth !== null) {
          liveSession.activityRevision += 1;
          liveSession.viewHealth = null;
          hasStateChanged = true;
        }
        break;
      }

      case "approval/requested": {
        const pendingApprovalId = str(payload["approvalId"]);
        if (
          pendingApprovalId &&
          !liveSession.pendingApprovals.has(pendingApprovalId) &&
          !this.isResearchSession(sessionIdentifier)
        ) {
          liveSession.pendingApprovals.add(pendingApprovalId);
          liveSession.pendingApprovalDetails.set(pendingApprovalId, { ...payload });
          hasStateChanged = true;
          this.wake(sessionIdentifier);
        }
        break;
      }

      case "approval/resolved": {
        const resolvedApprovalId = str(payload["approvalId"]);
        if (resolvedApprovalId) {
          this.authorizationHub?.cancel(`muse_${resolvedApprovalId}`);
          liveSession.pendingApprovalDetails.delete(resolvedApprovalId);
        }
        hasStateChanged = resolvedApprovalId ? liveSession.pendingApprovals.delete(resolvedApprovalId) : false;
        break;
      }

      case "userInput/requested": {
        const requestedInputId = str(payload["userInputId"]);
        if (
          requestedInputId &&
          !liveSession.pendingInputs.has(requestedInputId) &&
          !this.isResearchSession(sessionIdentifier)
        ) {
          liveSession.pendingInputs.add(requestedInputId);
          liveSession.pendingInputDetails.set(requestedInputId, { ...payload });
          hasStateChanged = true;
          this.wake(sessionIdentifier);
        }
        break;
      }

      case "userInput/settled": {
        const settledInputId = str(payload["userInputId"]);
        if (settledInputId) {
          liveSession.pendingInputDetails.delete(settledInputId);
        }
        hasStateChanged = settledInputId ? liveSession.pendingInputs.delete(settledInputId) : false;
        break;
      }

      case "session/closed": {
        if (isRetiredHost) {
          break;
        }
        liveSession.activityRevision += 1;
        hasStateChanged =
          liveSession.activeTurnId !== null ||
          liveSession.pendingApprovals.size > 0 ||
          liveSession.pendingInputs.size > 0;

        liveSession.activeTurnId = null;
        liveSession.turnStartedAt = null;
        liveSession.turnHost = null;
        liveSession.pendingApprovals.clear();
        liveSession.pendingApprovalDetails.clear();
        liveSession.pendingInputs.clear();
        liveSession.pendingInputDetails.clear();
        this.sessionHosts.delete(sessionIdentifier);
        this.effortApplied.delete(sessionIdentifier);
        this.approvalModeApplied.delete(sessionIdentifier);
        this.modelTrials.delete(sessionIdentifier);
        break;
      }

      case "session/modelChanged": {
        const announcedModelId = str(payload["modelId"]);
        if (announcedModelId) {
          const isUserDriven = payload["source"] === "user";
          const isTrialModelMatch =
            isUserDriven && this.modelTrials.get(sessionIdentifier) === announcedModelId;

          this.store.updateSession(
            sessionIdentifier,
            isTrialModelMatch
              ? { modelId: announcedModelId, chosenModelId: null }
              : isUserDriven
                ? { modelId: announcedModelId, chosenModelId: announcedModelId }
                : { modelId: announcedModelId },
          );
          this.voiceService?.onMuseSessionModelChanged(sessionIdentifier, announcedModelId);
        }
        break;
      }

      case "session/tokenUsage": {
        this.recordUsage(
          sessionIdentifier,
          payload,
          undefined,
          hostIdentifier ? this.hosts.get(hostIdentifier)?.providerId : undefined,
        );
        break;
      }

      case "session/goalChanged": {
        const extractedGoal = goalOf(payload["goal"]);
        if (extractedGoal !== undefined) {
          liveSession.goal = extractedGoal;
          liveSession.goalSeq += 1;
          liveSession.goalCursor = str(payload["viewCursor"]);
          hasStateChanged = true;
        }
        break;
      }

      case "item/started":
      case "item/updated": {
        if (!isRetiredHost && itemRecord) {
          this.recordLiveItem(liveSession, itemRecord, false);
        }
        break;
      }

      case "item/delta": {
        if (!isRetiredHost) {
          this.applyLiveItemDelta(liveSession, payload);
        }
        break;
      }

      case "item/completed": {
        const completedItem = asRecord(payload["item"]);
        if (!isRetiredHost && completedItem) {
          this.recordLiveItem(liveSession, completedItem, true);
        }
        if (
          completedItem &&
          completedItem["kind"] === "userMessage" &&
          !this.isResearchSession(sessionIdentifier)
        ) {
          this.maybeTitle(sessionIdentifier, completedItem);
        }
        break;
      }

      case "session/nameChanged": {
        this.adoptMuseName(sessionIdentifier, str(payload["name"]));
        break;
      }

      case "session/reasoningEffortChanged": {
        const updatedEffort = payload["reasoningEffort"];
        if (isReasoningEffortOrNull(updatedEffort)) {
          this.effortApplied.set(sessionIdentifier, updatedEffort);
        }
        break;
      }

      case "skill/changed": {
        const sessionRow = this.store.findSession(sessionIdentifier);
        this.skillCache.delete(sessionRow?.cwd || "__default__");
        break;
      }

      default:
        break;
    }

    if (hasStateChanged) {
      this.emitStatus(sessionIdentifier);
    }
  }

  /**
   * Verifies whether a turn has definitively completed according to durable storage.
   */
  private turnFinished(sessionIdentifier: string, turnIdentifier: string): boolean {
    try {
      const turnState = this.store.turnStatus(turnIdentifier, sessionIdentifier);
      return turnState !== null && turnState !== "running" && turnState !== "unknown";
    } catch {
      return false;
    }
  }

  /**
   * Registers turn commencement in durable persistence.
   */
  private recordTurnStart(sessionIdentifier: string, turnIdentifier: string): void {
    try {
      if (this.store.getSession(sessionIdentifier)) {
        this.store.registerTurn(turnIdentifier, sessionIdentifier);
      }
    } catch (recordErr) {
      const errText = recordErr instanceof Error ? recordErr.message : String(recordErr);
      this.log(`turn ${turnIdentifier} of ${sessionIdentifier} could not be recorded as started: ${errText}`);
    }
  }

  /**
   * Registers turn completion status in durable persistence.
   */
  private recordTurnEnd(sessionIdentifier: string, turnIdentifier: string, terminalOutcome: string): void {
    try {
      if (this.store.getSession(sessionIdentifier)) {
        this.store.finishTurn(turnIdentifier, sessionIdentifier, terminalOutcome);
      }
    } catch (recordErr) {
      const errText = recordErr instanceof Error ? recordErr.message : String(recordErr);
      this.log(`turn ${turnIdentifier} of ${sessionIdentifier} could not be recorded as ${terminalOutcome}: ${errText}`);
    }
  }

  /**
   * Propagates session title/rename to the corresponding Muse host when synchronization is enabled.
   */
  private async renameInMuse(sessionIdentifier: string, proposedName: string): Promise<void> {
    if (!this.options.syncSessionNames) {
      return;
    }
    const currentHostKey = this.sessionHosts.get(sessionIdentifier);
    const managedHost = currentHostKey ? this.hosts.get(currentHostKey) : undefined;
    if (!managedHost || this.renameRefused.has(managedHost.key)) {
      return;
    }
    try {
      await managedHost.manager.renameSession(sessionIdentifier, proposedName);
    } catch (renameErr) {
      this.refuseRenames(managedHost.key, errorInfo(renameErr).message);
    }
  }

  /**
   * Detects whether an error or failed item payload contains broken rename signatures in Muse event logs.
   */
  private noteRenameBreakage(hostIdentifier: string | null, eventPayload: Record<string, unknown>): void {
    if (!hostIdentifier || !this.options.syncSessionNames || this.renameRefused.has(hostIdentifier)) {
      return;
    }
    const directError = eventPayload["error"];
    if (directError !== undefined && directError !== null) {
      this.refuseRenames(hostIdentifier, typeof directError === "string" ? directError : JSON.stringify(directError));
    }
    const itemData = asRecord(eventPayload["item"]);
    if (
      itemData &&
      (/fail|error/i.test(str(itemData["status"]) ?? "") || (itemData["error"] !== undefined && itemData["error"] !== null))
    ) {
      this.refuseRenames(hostIdentifier, JSON.stringify(itemData));
    }
  }

  /**
   * Marks a host as refusing title sync when a known event-log decoding error is encountered.
   */
  private refuseRenames(hostIdentifier: string, errorMessageText: string): void {
    if (this.renameRefused.has(hostIdentifier) || !RENAME_DECODE_FAILURE.test(errorMessageText)) {
      return;
    }
    this.renameRefused.add(hostIdentifier);
    const renameRefuseLog =
      `Muse on host ${hostIdentifier} reported "missing field kind" while reading a session's event log, which a session/rename ` +
      "can cause; thread titles are no longer sent to it and stay in Ancilla only";
    this.log(renameRefuseLog);
  }

  /**
   * Project file operations dispatcher for browsing, reading, writing, and opening files.
   */
  private async files(
    httpMethod: string,
    routePath: string,
    parsedUrl: URL,
    incomingReq: IncomingMessage,
    outgoingRes: ServerResponse,
  ): Promise<boolean> {
    const isMutationReq = httpMethod === "PUT" || httpMethod === "POST";
    const parsedBody = isMutationReq ? await this.readBody(incomingReq) : {};
    const workspaceCwd = str(parsedBody["cwd"]) ?? parsedUrl.searchParams.get("cwd");
    const matchingProject = workspaceCwd ? this.store.getProject(workspaceCwd) : null;
    if (!workspaceCwd || !matchingProject) {
      const unknownFolderErr = "Unknown project folder.";
      throw new HttpError(404, unknownFolderErr);
    }

    const localProjectRoot = await this.localRootFor(workspaceCwd);
    this.assertWorkspaceAllowed(localProjectRoot);
    const targetRelativePath = str(parsedBody["path"]) ?? parsedUrl.searchParams.get("path") ?? "";

    if (httpMethod === "GET" && routePath === "/api/files/list") {
      const folderEntries = await listFolder(localProjectRoot, workspaceCwd, targetRelativePath);
      this.json(outgoingRes, 200, folderEntries);
      const isHandled = true;
      return isHandled;
    }

    if (httpMethod === "GET" && routePath === "/api/files/read") {
      const fileData = await readProjectFile(localProjectRoot, workspaceCwd, targetRelativePath);
      this.json(outgoingRes, 200, fileData);
      const isHandled = true;
      return isHandled;
    }

    if ((httpMethod === "GET" || httpMethod === "HEAD") && routePath === "/api/files/raw") {
      await serveProjectFile(incomingReq, outgoingRes, localProjectRoot, workspaceCwd, targetRelativePath);
      const isHandled = true;
      return isHandled;
    }

    if (httpMethod === "GET" && routePath === "/api/files/search") {
      const searchPattern = parsedUrl.searchParams.get("q") ?? "";
      const searchResults = await searchProjectFiles(localProjectRoot, searchPattern);
      this.json(outgoingRes, 200, { files: searchResults });
      const isHandled = true;
      return isHandled;
    }

    if (httpMethod === "PUT" && routePath === "/api/files/write") {
      const fileContent = parsedBody["content"];
      if (typeof fileContent !== "string") {
        const missingContentErr = "content is required.";
        throw new HttpError(400, missingContentErr);
      }
      const baselineMtime = parsedBody["baseMtimeMs"];
      const writeOutcome = await writeProjectFile(
        localProjectRoot,
        workspaceCwd,
        targetRelativePath,
        fileContent,
        typeof baselineMtime === "number" ? baselineMtime : null,
      );
      this.json(outgoingRes, 200, writeOutcome);
      const isHandled = true;
      return isHandled;
    }

    if (httpMethod === "POST" && routePath === "/api/files/open") {
      if (this.options.cloudMode) {
        throw new HttpError(403, "Local OS file/editor opener is disabled in cloud mode.");
      }
      const { abs: absoluteFilePath } = await resolveInRoot(localProjectRoot, targetRelativePath, workspaceCwd);
      await this.opener(absoluteFilePath, "files");
      this.json(outgoingRes, 200, { ok: true });
      const isHandled = true;
      return isHandled;
    }

    const isHandled = false;
    return isHandled;
  }

  /**
   * Resolve only credentials belonging to this runtime. Keychain-only logins and a named account under WSL use MSP
   * observations; the default login under WSL is the file inside the distro.
   */
  private async quotaAuthPath(accountId: string | null): Promise<string | null> {
    if (await this.museRuntime() === "wsl") return this.wslQuotaAuthPath(accountId);
    if (process.env["META_API_KEY"]) return null;
    if (accountId) {
      // A global auth override defeats isolated account roots; do not assign it to every profile.
      if (process.env["MUSE_AUTH_PATH"]) return null;
      const profile = await this.profiles.getProfile(accountId);
      return join(profile.roots.config, "muse", "auth.json");
    }
    return process.env["MUSE_AUTH_PATH"] || join(process.env["XDG_CONFIG_HOME"] || join(this.options.home, ".config"), "muse", "auth.json");
  }

  /**
   * The default login of Muse in WSL, as the Windows side can open it. The login Muse uses is the file in the
   * distro, never the one on the Windows side (unless the distro's own variables name a folder under /mnt/<drive>,
   * where Muse reads it too), and this process's own environment is the Windows one: runtime.json's `wslEnv` says
   * what Muse there was told, and a variable the user's own WSLENV forwards is not seen. An API key, here or for the
   * distro, or an auth file named by this process's environment leaves no direct read, as it does natively.
   */
  private async wslQuotaAuthPath(accountId: string | null): Promise<string | null> {
    if (accountId !== null || this.options.platform !== "win32" || process.env["META_API_KEY"] || process.env["MUSE_AUTH_PATH"] ||
      this.options.wslEnv["META_API_KEY"]) return null;
    const distro = this.wslDistro();
    if (!isDistroName(distro)) return null;
    const linux = await linuxAuthPath(this.options.wslEnv, () => this.wslHomes.get(distro));
    if (!linux) return null;
    return this.wslQuota.localPath ? await this.wslQuota.localPath(distro, linux) : localAuthPath(distro, linux);
  }

  /** The distro user's home folder, as `wsl.exe` prints it; null when the call fails or runs out of time. */
  private async askWslHome(distro: string): Promise<string | null> {
    const plan = planHostCommand({ platform: this.options.platform, distro, runtime: "wsl", program: "sh", args: ["-c", 'printf %s "$HOME"'] });
    const timeoutMs = this.wslQuota.homeTimeoutMs ?? WSL_HOME_TIMEOUT_MS;
    const env = this.wslEnvFor();
    const result = await this.options.exec(plan.command, plan.args, { timeoutMs, ...(env ? { env } : {}) });
    return result.exitCode === 0 && !result.timedOut ? result.stdout : null;
  }

  /** Whether the quota of this login is read from inside a WSL distro, where a stopped one must not hold anything up. */
  private async readsWslLogin(accountId: string | null): Promise<boolean> {
    try {
      return accountId === null && this.options.platform === "win32" && await this.museRuntime() === "wsl";
    } catch { return false; }
  }

  /**
   * One kind of look at a WSL login (`scope`, `read` or `identity`), given up on after `readTimeoutMs`: `fallback()` is the answer
   * then, and whatever the look still does is checked by the revision. Opening a file in a stopped or slow distro can
   * hold a thread of the pool for as long as the distro takes, so once a look has outlived its bound the same kind is
   * not started again, and answers `fallback()` at once, until a look that outlived it has settled. The first to
   * settle lifts the hold; what keeps overlapping looks from each pinning a thread is the one open per login file in
   * subscriptionQuota.ts. The environment probe that finds the distro is not part of this bound.
   */
  private async wslUnit<T, F>(kind: string, start: () => Promise<T>, fallback: () => F): Promise<T | F> {
    if (this.wslStuck.has(kind)) return fallback();
    const run = start();
    let settled = false;
    const done = () => { settled = true; };
    run.then(done, done);
    const answer = await withinMs(run, this.wslQuota.readTimeoutMs ?? WSL_READ_TIMEOUT_MS);
    if (settled) return answer as T;
    this.wslStuck.add(kind);
    const free = () => { this.wslStuck.delete(kind); };
    run.then(free, free);
    return fallback();
  }

  /**
   * Only the non-secret identity scopes durable readings; no credentials enter the quota cache. A WSL look that gave
   * up says nothing about the login, so the identity last seen stands rather than reading as a login that changed.
   */
  private async quotaCacheScope(accountId: string | null): Promise<string | null> {
    if (!await this.readsWslLogin(accountId)) return this.quotaScopeOf(accountId);
    return this.wslUnit("scope", () => this.quotaScopeOf(accountId), () => this.quotaScopes.get(accountId) ?? null);
  }

  private async quotaScopeOf(accountId: string | null): Promise<string | null> {
    try {
      const path = await this.quotaAuthPath(accountId);
      if (!path) return null;
      const email = await subscriptionIdentity(path);
      if (!email) return null;
      return createHash("sha256").update(JSON.stringify([
        this.options.platform, await this.museRuntime(), this.options.musePath ?? "muse", accountId, path, email,
      ])).digest("hex");
    } catch { return null; }
  }

  /**
   * A stamp well ahead of this clock would outrank every honest reading until real time caught up, and its saved
   * row would outrank them after a restart. A frame counts as arriving when it first did, and the same observation
   * read again keeps that moment, so a runtime that stops reporting still goes stale. A saved row did not arrive
   * just now and nothing says when it was observed, so it is restored as an old reading: it neither claims to be
   * fresh nor outranks a reading Muse made since.
   */
  private settleStamp(usage: SubscriptionUsage, accountId: string | null, origin: "meta" | "runtime" | "saved"): SubscriptionUsage {
    const now = Date.now();
    if (usage.observedAtMs <= now + QUOTA_CLOCK_SKEW_MS) return usage;
    if (origin === "saved") return { ...usage, observedAtMs: now - QUOTA_RESTORED_AGE_MS };
    const seen = this.clampedStamps.get(accountId);
    const to = seen?.from === usage.observedAtMs ? seen.to : now;
    this.clampedStamps.set(accountId, { from: usage.observedAtMs, to });
    return { ...usage, observedAtMs: to };
  }

  /** A newer observation wins; cached readings keep their original timestamp and source account. */
  private observeUsage(reported: SubscriptionUsage | null, accountId: string | null = null,
    origin: "meta" | "runtime" | "saved" = "runtime", scope: string | null = null): void {
    if (!reported || (accountId && this.removedQuotaAccounts.has(accountId))) return;
    const usage = this.settleStamp(reported, accountId, origin);
    const direct = this.directQuota.get(accountId);
    if (direct?.status === "no-subscription" && direct.checkedAtMs >= usage.observedAtMs) return;
    const prior = accountId ? this.planUsageByAccount.get(accountId) : this.defaultPlanUsage;
    if (prior && prior.observedAtMs > usage.observedAtMs) return;
    if (origin === "saved" && prior?.observedAtMs === usage.observedAtMs) return;
    const changed = !sameSubscriptionUsage(prior, usage);
    if (accountId) this.planUsageByAccount.set(accountId, usage);
    else this.defaultPlanUsage = usage;
    // When Meta and the runtime report the very same observation, the account's own reading is the better label.
    if (changed || origin !== "runtime" || this.usageSources.get(accountId) !== "meta") this.usageSources.set(accountId, origin);
    this.quotaScopes.set(accountId, scope);
    if (!this.planUsage || this.planUsage.observedAtMs < usage.observedAtMs ||
      (this.planUsageAccountId === accountId && this.planUsage.observedAtMs === usage.observedAtMs)) {
      this.planUsage = usage;
      this.planUsageAccountId = accountId;
    }
    if (changed && origin !== "saved") {
      if (scope) this.store.setSubscriptionUsage(scope, usage);
      const planPayload = { type: "plan-usage" as const, usage, accountId };
      this.emit("ancilla", planPayload);
    } else if (origin === "saved" && usage !== reported && scope) {
      // Heal a saved row that was stamped in the future, so the next start reads it as an ordinary old reading.
      this.store.setSubscriptionUsage(scope, usage);
    }
  }

  private forgetQuota(accountId: string | null): void {
    if (accountId) this.planUsageByAccount.delete(accountId);
    else this.defaultPlanUsage = null;
    this.usageSources.delete(accountId);
    this.lastPlanNames.delete(accountId);
    this.clampedStamps.delete(accountId);
    this.quotaScopes.delete(accountId);
    this.directQuota.delete(accountId);
    const readings: [string | null, SubscriptionUsage][] = [...this.planUsageByAccount];
    if (this.defaultPlanUsage) readings.push([null, this.defaultPlanUsage]);
    readings.sort((a, b) => b[1].observedAtMs - a[1].observedAtMs);
    this.planUsage = readings[0]?.[1] ?? null;
    this.planUsageAccountId = readings[0]?.[0] ?? null;
  }

  private isCurrentQuotaHost(host: ManagedHost): boolean {
    return host.providerId === "muse" && this.hosts.get(host.key) === host && (!host.accountId ||
      (!this.removedQuotaAccounts.has(host.accountId) &&
        host.quotaAccountGeneration === (this.quotaAccountGenerations.get(host.accountId) ?? 0)));
  }

  /** A wedged runtime must not block fresh Meta readings or accumulate another RPC on every page refresh. */
  private async readHostQuota(host: ManagedHost): Promise<SubscriptionUsage | null> {
    let pending = this.pendingHostQuotas.get(host);
    if (!pending) {
      pending = host.manager.readSubscriptionUsage().finally(() => { this.pendingHostQuotas.delete(host); });
      this.pendingHostQuotas.set(host, pending);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Muse quota read timed out")), 2000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** Reads Meta's subscription snapshot plus host observations; never launches a session or model call. */
  private async readPlanUsage(forceRefresh = false): Promise<{
    usage: SubscriptionUsage | null; byAccount: Record<string, SubscriptionUsage>; accountId: string | null;
    saved: boolean; savedAccountIds: string[]; status: "ready" | "no-host" | "unobserved" | "unavailable";
    accounts: PlanAccountUsage[];
    providerQuotas: Record<string, unknown>[];
  }> {
    const revision = ++this.planUsageReadRevision;
    const profiles = await this.profiles.listProfiles().catch(() => []);
    const sources = new Set<string | null>([null, ...profiles.map((profile: ProfileRecord) => profile.id), ...this.planUsageByAccount.keys()]);
    const scopes = new Map<string | null, string | null>();
    await Promise.all([...sources].map(async (accountId) => { scopes.set(accountId, await this.quotaCacheScope(accountId)); }));
    for (const [accountId, scope] of scopes) {
      if (revision !== this.planUsageReadRevision || (accountId && this.removedQuotaAccounts.has(accountId))) continue;
      if (this.quotaScopes.has(accountId) && this.quotaScopes.get(accountId) !== scope) this.forgetQuota(accountId);
      if (scope) this.observeUsage(this.store.getSubscriptionUsage(scope), accountId, "saved", scope);
      this.quotaScopes.set(accountId, scope);
    }
    const hosts = [...this.hosts.values()].filter((h) => h.providerId === "muse");
    const hostOutcomes = new Map<string | null, { attempted: number; succeeded: number; usageAtStart: SubscriptionUsage | null }>();
    let failed = 0;
    const hostReads = hosts.map(async (managed) => {
      let outcome: { attempted: number; succeeded: number; usageAtStart: SubscriptionUsage | null } | undefined;
      try {
        // A host started under a different login must not overwrite the newly selected login's reading.
        if (revision !== this.planUsageReadRevision || !this.isCurrentQuotaHost(managed) ||
          managed.quotaCacheScope !== (scopes.get(managed.accountId) ?? null)) return;
        outcome = hostOutcomes.get(managed.accountId) ?? { attempted: 0, succeeded: 0,
          usageAtStart: managed.accountId ? this.planUsageByAccount.get(managed.accountId) ?? null : this.defaultPlanUsage };
        outcome.attempted += 1;
        hostOutcomes.set(managed.accountId, outcome);
        const usage = await this.readHostQuota(managed);
        // Identity checks happen asynchronously. A newer read, account removal, or host replacement can
        // invalidate this request while Muse is answering; only the still-current source may publish it.
        if (revision !== this.planUsageReadRevision || !this.isCurrentQuotaHost(managed) ||
          this.quotaScopes.get(managed.accountId) !== managed.quotaCacheScope) return;
        outcome.succeeded += 1;
        this.observeUsage(usage, managed.accountId, "runtime", managed.quotaCacheScope);
      } catch { failed += 1; }
    });
    const skipDirectMuseReads =
      !this.hasCustomHostFactory && !this.hasCustomExec && !(await this.environment(false).catch(() => ({ museFound: true }))).museFound;
    const directReads = skipDirectMuseReads
      ? []
      : [...sources].map(async (accountId) => {
      const direct = async () => {
        try {
          const path = await this.quotaAuthPath(accountId);
          const reading = path ? await this.subscriptionReader.read(path, accountId) : null;
          if (revision !== this.planUsageReadRevision || this.closed || (accountId && this.removedQuotaAccounts.has(accountId))) return;
          // Login can change while Meta answers, even if no other quota request has noticed it yet.
          const scope = await this.quotaCacheScope(accountId);
          if (revision !== this.planUsageReadRevision) return;
          if (scope !== scopes.get(accountId)) { this.forgetQuota(accountId); this.quotaScopes.set(accountId, scope); return; }
          if (!reading) { this.directQuota.delete(accountId); return; }
          if (reading.status === "no-subscription") {
            // A plan that ended is not the plan to show after the next failed check.
            this.lastPlanNames.delete(accountId);
            const prior = accountId ? this.planUsageByAccount.get(accountId) : this.defaultPlanUsage;
            if (!prior || prior.observedAtMs <= reading.checkedAtMs) this.forgetQuota(accountId);
          } else if (reading.planName) this.lastPlanNames.set(accountId, reading.planName);
          this.directQuota.set(accountId, reading);
          this.quotaScopes.set(accountId, scope);
          this.observeUsage(reading.usage, accountId, "meta", scope);
        } catch { /* A missing or inaccessible profile still has its runtime-only row below. */ }
      };
      // A WSL login is read through a distro that may be stopped or slow; the page does not wait long for it.
      await (await this.readsWslLogin(accountId) ? this.wslUnit("read", direct, () => undefined) : direct());
    });
    const otherHostReads = [...this.hosts.values()]
      .filter((h) => h.providerId !== "muse")
      .map(async (managed) => {
        try {
          const usage = await this.readHostQuota(managed);
          if (usage && this.hosts.get(managed.key) === managed) {
            const pKey = `${managed.providerId}::${managed.accountId ?? "default"}`;
            const prev = this.providerUsageByKey.get(pKey);
            if (!prev || usage.observedAtMs >= prev.observedAtMs) {
              this.providerUsageByKey.set(pKey, usage);
              if (managed.quotaCacheScope) {
                this.store.setSubscriptionUsage(managed.quotaCacheScope, usage);
              }
            }
          }
        } catch {
          /* ignore unsupported or timed-out non-Muse quota checks */
        }
      });
    const activeCodexAccounts = new Set<string | null>(
      [...this.hosts.values()].filter((h) => h.providerId === "codex").map((h) => h.accountId),
    );
    const codexTargets = new Set<string | null>(
      this.store.listProviderAccounts("codex").map((acc) => acc.id),
    );
    const canProbeDefaultCodex =
      Boolean(this.readCodexQuotaFn) ||
      (!this.hasCustomHostFactory && !this.providerHostFactory && !this.hasCustomExec);
    if (canProbeDefaultCodex) {
      codexTargets.add(null);
    }
    const codexDirectReads = [...codexTargets]
      .filter((accId) => !activeCodexAccounts.has(accId))
      .map(async (accId) => {
        try {
          const usage = await this.probeCodexQuotaOnce(accId, forceRefresh);
          if (usage && !this.closed) {
            const pKey = `codex::${accId ?? "default"}`;
            const prev = this.providerUsageByKey.get(pKey);
            if (!prev || usage.observedAtMs >= prev.observedAtMs) {
              this.providerUsageByKey.set(pKey, usage);
              this.store.setSubscriptionUsage(`provider-quota:codex:${accId ?? "default"}`, usage);
            }
          }
        } catch {
          /* ignore transient Codex quota probe failure */
        }
      });
    await Promise.all([...hostReads, ...directReads, ...otherHostReads, ...codexDirectReads]);
    const accounts: PlanAccountUsage[] = [null, ...profiles.map((profile: ProfileRecord) => profile.id)]
      .filter((id) => id === null || !this.removedQuotaAccounts.has(id))
      .map((accountId) => {
        const reading = this.directQuota.get(accountId);
        const usage = accountId ? this.planUsageByAccount.get(accountId) ?? null : this.defaultPlanUsage;
        const newerRuntime = usage !== null && reading !== undefined && usage.observedAtMs > reading.checkedAtMs;
        const outcome = hostOutcomes.get(accountId);
        const hostUnavailable = outcome && outcome.attempted > 0 && outcome.succeeded === 0 && usage === outcome.usageAtStart;
        const status = newerRuntime ? "runtime-only" : reading?.status ?? (hostUnavailable ? "unavailable" : "runtime-only");
        // Only Meta names the plan, and only when it answers. A failed check, a login it rejected and a login that no
        // longer holds a token (so no check ran) keep the name it gave before; a changed login, an ended plan and a
        // removed account have already cleared it.
        const unanswered = !reading || reading.status === "unavailable" || reading.status === "login-required";
        const kept = unanswered ? this.lastPlanNames.get(accountId) : undefined;
        return {
          accountId, usage: status === "no-subscription" ? null : usage,
          planName: reading?.planName ?? kept ?? null,
          source: usage ? this.usageSources.get(accountId) ?? "runtime" : null,
          status, checkedAtMs: reading?.checkedAtMs ?? null,
        };
      });
    const metaAvailable = accounts.some((account) => account.status === "ready");
    const providerQuotas = this.providerQuotasView();
    return {
      usage: this.planUsage,
      byAccount: Object.fromEntries(this.planUsageByAccount),
      accountId: this.planUsageAccountId,
      saved: this.planUsage !== null && this.usageSources.get(this.planUsageAccountId) === "saved",
      savedAccountIds: [...this.usageSources].flatMap(([id, source]) => id !== null && source === "saved" ? [id] : []),
      status: metaAvailable ? "ready" : hosts.length === 0 ? "no-host" : failed === hosts.length ? "unavailable" : this.planUsage ? "ready" : "unobserved",
      accounts,
      providerQuotas,
    };
  }

  /** Muse named or renamed the session, here or in another client; the newest name wins, and a typed title stays typed. */
  private adoptMuseName(targetSessionId: string, candidateName: string | null): void {
    const sanitizedTitle = candidateName?.trim().slice(0, 200);
    const existingRow = sanitizedTitle ? this.store.getSession(targetSessionId) : null;
    if (!sanitizedTitle || !existingRow || existingRow.title === sanitizedTitle) {
      return;
    }
    if (!this.options.syncSessionNames && existingRow.titleSource !== "placeholder") {
      return;
    }
    this.titleUpgradePending.delete(targetSessionId);
    this.store.updateSession(targetSessionId, {
      title: sanitizedTitle,
      titleSource: existingRow.titleSource === "user" ? "user" : "auto",
    });
    this.notifySessionsChange();
  }

  private async applyApprovalMode(
    sessionMgr: SessionManager,
    targetSessionId: string,
    requestedMode: ApprovalMode,
  ): Promise<void> {
    if (this.approvalModeApplied.get(targetSessionId) === requestedMode) {
      return;
    }
    try {
      await sessionMgr.setSessionApprovalMode(targetSessionId, requestedMode);
      this.approvalModeApplied.set(targetSessionId, requestedMode);
    } catch (setModeErr) {
      const errKind = errorInfo(setModeErr).kind;
      if (errKind === "sessionNotLoaded" || errKind === "sessionStreamMismatch" || errKind === "sessionNotFound") {
        throw setModeErr;
      }
    }
  }

  private async applyEffort(
    sessionMgr: SessionManager,
    targetSessionId: string,
    targetEffort: ReasoningEffort | null,
  ): Promise<void> {
    if (this.effortApplied.get(targetSessionId) === targetEffort) {
      return;
    }
    try {
      await sessionMgr.setReasoningEffort(targetSessionId, targetEffort);
      this.effortApplied.set(targetSessionId, targetEffort);
    } catch (setEffortErr) {
      const errKind = errorInfo(setEffortErr).kind;
      if (errKind === "sessionNotLoaded" || errKind === "sessionStreamMismatch" || errKind === "sessionNotFound") {
        throw setEffortErr;
      }
    }
  }

  private maybeTitle(targetSessionId: string, userItem: Record<string, unknown>): void {
    const sessionRow = this.store.getSession(targetSessionId);
    if (!sessionRow || sessionRow.titleSource !== "placeholder") {
      return;
    }
    const rawUserText = str(userItem["displayText"]) ?? str(userItem["text"]) ?? "";
    const generatedTitle = deriveTitle(rawUserText);
    if (generatedTitle) {
      this.store.updateSession(targetSessionId, { title: generatedTitle, titleSource: "auto" });
      this.titleUpgradePending.add(targetSessionId);
      void this.maybeUpgradeThreadTitle(targetSessionId, rawUserText);
      this.notifySessionsChange();
    }
  }
  private normalizeProviderId(value: unknown): ProviderId {
    return normalizeProviderIdValue(value);
  }

  private profilesFor(): ProfileIsolator {
    if (!this.profileIsolator) {
      const inMemory = this.options.dataDir === ":memory:";
      this.providerSecrets ??= new FileSecretStore(
        inMemory ? null : join(this.options.dataDir, "provider-secrets.json"),
        () => Date.now(),
        (line) => this.log(line),
        this.masterKey,
      );
      this.profileIsolator = new ProfileIsolator(
        inMemory ? null : this.options.dataDir,
        this.providerSecrets,
      );
    }
    return this.profileIsolator;
  }

  private cliHostPathFor(cwd: string, providerId: ProviderId): string {
    if (!cwd || this.options.platform !== "win32") {
      return cwd;
    }
    const cachedRuntime = this.providerProbeCache?.probes[providerId]?.runtime;
    const runtime = cachedRuntime && cachedRuntime !== "builtin" ? cachedRuntime : (this.runtimeHint() ?? this.runtimeKnown);
    if (runtime === "native") {
      return this.spawnCwdFor(cwd);
    }
    const unc = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(cwd);
    if (unc) {
      return "/" + (unc[2] ?? "").replace(/\\/g, "/");
    }
    if (isWindowsAbs(cwd)) {
      try {
        return toWslPath(cwd);
      } catch {
        return cwd;
      }
    }
    return cwd;
  }

  private providerAccountView(record: ProviderAccountRecord): Record<string, unknown> {
    const isolator = this.profilesFor();
    return {
      id: record.id,
      providerId: record.providerId,
      name: record.name,
      runtimeOverride: record.runtimeOverride,
      binaryPath: record.binaryPath,
      customArgs: record.customArgs,
      apiKind: record.apiKind,
      apiBaseUrl: record.apiBaseUrl,
      hasApiKey: isolator.resolveApiKey(record) !== null,
      stripAmbientKeys: record.stripAmbientKeys,
      defaultModelId: record.defaultModelId,
      customModels: record.customModels,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
    };
  }

  private async closeProviderAccountHosts(providerId: ProviderId, accountId: string | null, reason: string): Promise<void> {
    const matching = [...this.hosts.values()].filter(
      (h) => h.providerId === providerId && h.accountId === accountId,
    );
    await Promise.all(
      matching.map(async (managed) => {
        await this.closeHost(managed);
        this.forgetHost(managed, reason);
      }),
    );
  }

  private async createOrUpdateProviderAccount(
    existingId: string | null,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const existing = existingId ? this.store.getProviderAccount(existingId) : null;
    if (existingId && !existing) {
      throw new HttpError(404, `Unknown provider account "${existingId}".`);
    }

    const rawProvider = body["providerId"] ?? existing?.providerId;
    if (!isProviderId(rawProvider)) {
      throw new HttpError(400, "A valid providerId is required.");
    }
    if (rawProvider === "muse") {
      throw new HttpError(400, "Muse profiles are managed through /api/accounts.");
    }
    const providerId: ProviderId = rawProvider;

    const rawName = str(body["name"])?.trim() ?? existing?.name;
    if (!rawName || rawName.length > 120) {
      throw new HttpError(400, "name must be 1 to 120 characters.");
    }

    let id = existingId ?? str(body["id"])?.trim() ?? null;
    if (!id) {
      const slug = rawName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "account";
      id = `${slug}-${randomUUID().slice(0, 6)}`;
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(id)) {
      throw new HttpError(400, "Account id must contain only letters, digits, dots, hyphens or underscores.");
    }
    if (!existingId && body["upsert"] !== true && this.store.getProviderAccount(id)) {
      throw new HttpError(409, `Provider account "${id}" already exists.`);
    }

    let apiKind: ApiProviderKind | null = existing?.apiKind ?? (providerId === "api" ? "openai" : null);
    if ("apiKind" in body) {
      const k = body["apiKind"];
      if (k === null) {
        apiKind = null;
      } else if (k === "openai" || k === "anthropic" || k === "google") {
        apiKind = k;
      } else {
        throw new HttpError(400, "apiKind must be openai, anthropic or google.");
      }
    }

    let apiBaseUrl: string | null =
      existing?.apiBaseUrl ??
      (providerId === "api"
        ? apiKind === "anthropic"
          ? "https://api.anthropic.com/v1"
          : apiKind === "google"
            ? "https://generativelanguage.googleapis.com/v1beta"
            : "https://api.openai.com/v1"
        : null);
    const baseInput = "apiBaseUrl" in body ? body["apiBaseUrl"] : ("baseUrl" in body ? body["baseUrl"] : undefined);
    if (baseInput !== undefined) {
      if (baseInput === null || baseInput === "") {
        apiBaseUrl = null;
      } else if (typeof baseInput === "string") {
        let parsed: URL;
        try {
          parsed = new URL(baseInput.trim());
        } catch {
          throw new HttpError(400, "apiBaseUrl must be a valid http:// or https:// URL.");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new HttpError(400, "apiBaseUrl must use http:// or https://.");
        }
        apiBaseUrl = baseInput.trim().replace(/\/+$/, "");
      } else {
        throw new HttpError(400, "apiBaseUrl must be a string or null.");
      }
    }

    const binaryInput = "binaryPath" in body ? body["binaryPath"] : ("command" in body ? body["command"] : undefined);
    let binaryPath: string | null | undefined = undefined;
    if (binaryInput !== undefined) {
      if (binaryInput === null || binaryInput === "") {
        binaryPath = null;
      } else if (typeof binaryInput === "string" && binaryInput.trim().length > 0) {
        binaryPath = binaryInput.trim();
      } else {
        throw new HttpError(400, "binaryPath must be a string or null.");
      }
    }

    const argsInput = "customArgs" in body ? body["customArgs"] : ("args" in body ? body["args"] : undefined);
    let customArgs: string[] | undefined = undefined;
    if (argsInput !== undefined) {
      if (!Array.isArray(argsInput) || !argsInput.every((item) => typeof item === "string")) {
        throw new HttpError(400, "customArgs must be an array of strings.");
      }
      customArgs = argsInput.map((s) => s.trim()).filter(Boolean);
    }

    let runtimeOverride: string | null | undefined = undefined;
    if ("runtimeOverride" in body) {
      const r = body["runtimeOverride"];
      if (r === null || r === "") {
        runtimeOverride = null;
      } else if (r === "native" || r === "wsl" || r === "posix") {
        runtimeOverride = r;
      } else {
        throw new HttpError(400, "runtimeOverride must be native, wsl, posix or null.");
      }
    }

    let stripAmbientKeys: boolean | undefined = undefined;
    if ("stripAmbientKeys" in body) {
      if (typeof body["stripAmbientKeys"] !== "boolean") {
        throw new HttpError(400, "stripAmbientKeys must be a boolean.");
      }
      stripAmbientKeys = body["stripAmbientKeys"];
    }

    let defaultModelId: string | null | undefined = undefined;
    if ("defaultModelId" in body) {
      const m = body["defaultModelId"];
      if (m === null || m === "") {
        defaultModelId = null;
      } else if (typeof m === "string") {
        defaultModelId = m.trim();
      } else {
        throw new HttpError(400, "defaultModelId must be a string or null.");
      }
    }

    let customModels: string[] | undefined = undefined;
    if ("customModels" in body) {
      if (!Array.isArray(body["customModels"]) || !body["customModels"].every((m) => typeof m === "string")) {
        throw new HttpError(400, "customModels must be an array of model ID strings.");
      }
      customModels = [...new Set((body["customModels"] as string[]).map((m) => m.trim()).filter(Boolean))];
    }

    const isolator = this.profilesFor();
    let secretKeyId: string | null | undefined = undefined;
    if ("apiKey" in body) {
      const keyVal = body["apiKey"];
      if (keyVal === null || keyVal === "") {
        if (existing) {
          isolator.deleteApiKey(existing);
        }
        secretKeyId = null;
      } else if (typeof keyVal === "string" && keyVal.trim().length > 0) {
        secretKeyId = isolator.setApiKey(id, keyVal.trim());
      } else {
        throw new HttpError(400, "apiKey must be a non-empty string or null.");
      }
    }

    if (providerId !== "api") {
      isolator.profileDir(providerId, id);
    }

    const saved = this.store.upsertProviderAccount({
      id,
      providerId,
      name: rawName,
      ...(runtimeOverride !== undefined ? { runtimeOverride } : {}),
      ...(binaryPath !== undefined ? { binaryPath } : {}),
      ...(customArgs !== undefined ? { customArgs } : {}),
      apiKind,
      apiBaseUrl,
      ...(secretKeyId !== undefined ? { secretKeyId } : {}),
      ...(stripAmbientKeys !== undefined ? { stripAmbientKeys } : {}),
      ...(defaultModelId !== undefined ? { defaultModelId } : {}),
      ...(customModels !== undefined ? { customModels } : {}),
    });

    if (existing) {
      await this.closeProviderAccountHosts(providerId, id, "Provider account configuration changed.");
    }
    await this.resolveDefaultThreadProvider();
    this.notifySessionsChange();

    return this.providerAccountView(saved);
  }

  private async removeProviderAccount(accountId: string): Promise<void> {
    const existing = this.store.getProviderAccount(accountId);
    if (!existing) {
      throw new HttpError(404, `Unknown provider account "${accountId}".`);
    }
    const isolator = this.profilesFor();
    isolator.deleteApiKey(existing);
    if (this.options.dataDir !== ":memory:" && existing.providerId !== "api") {
      const dir = isolator.profileDir(existing.providerId, accountId);
      if (dir) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    this.store.deleteProviderAccount(accountId);
    this.providerUsageByKey.delete(`${existing.providerId}::${accountId}`);
    await this.closeProviderAccountHosts(existing.providerId, accountId, "Provider account was removed.");
    await this.resolveDefaultThreadProvider();
    this.notifySessionsChange();
  }

  private managedCliRoot(): string | null {
    return this.providerCliInstaller.rootDir();
  }

  private async probeProvidersCached(refresh: boolean): Promise<Record<string, ProviderBinaryProbe>> {
    const now = Date.now();
    if (!refresh && this.providerProbeCache && now - this.providerProbeCache.at < 30_000) {
      return this.providerProbeCache.probes;
    }
    const builtins = await probeAllBuiltinProviders({
      exec: this.options.exec,
      platform: this.options.platform,
      preference: this.options.runtime,
      distro: this.options.distro,
      managedCliRoot: this.managedCliRoot(),
    });
    const probes: Record<string, ProviderBinaryProbe> = { ...builtins };
    // Align Muse availability with `environment()` so explicit missing `--muse` paths never report available,
    // while managed Linux installs (`~/.local/bin/muse`) outside PATH are still discovered consistently.
    const env = await this.environment(refresh).catch(() => null);
    if (env) {
      const museRuntime: MuseRuntime = env.runtime === "native" || env.runtime === "wsl" ? env.runtime : "posix";
      probes["muse"] = {
        providerId: "muse",
        available: env.museFound,
        runtime: museRuntime,
        binaryPath: env.museFound ? env.musePath : null,
        distro: museRuntime === "wsl" ? env.defaultDistro : null,
        version: env.museFound ? (probes["muse"]?.version ?? null) : null,
      };
    }
    this.providerProbeCache = { at: now, probes };
    return probes;
  }

  private async listProvidersView(refresh: boolean): Promise<Record<string, unknown>> {
    const probes = await this.probeProvidersCached(refresh);
    const isolator = this.profilesFor();
    const allStoredAccounts = this.store.listProviderAccounts();
    const museAccounts = await this.accountList().catch(() => []);
    const museDefault = await this.defaultLoginIdentity().catch(() => ({ hasLogin: null, email: null }));

    const customIds = [
      ...new Set(
        allStoredAccounts
          .map((a) => a.providerId)
          .filter((id) => !(BUILTIN_PROVIDER_IDS as readonly string[]).includes(id)),
      ),
    ];
    const providerIds: ProviderId[] = [...BUILTIN_PROVIDER_IDS, ...customIds];
    const ambientKeyOverrides: Record<string, string[]> = {};

    const providers = await Promise.all(
      providerIds.map(async (providerId) => {
        const descriptor = descriptorForProvider(providerId);
        const ambient = detectAmbientKeyOverrides(providerId);
        if (ambient.length > 0) {
          ambientKeyOverrides[providerId] = ambient;
        }
        const accountsForProvider = allStoredAccounts.filter((a) => a.providerId === providerId);
        let probe = probes[providerId];
        if (!probe) {
          const customAccount = accountsForProvider[0] ?? null;
          probe = await probeProviderBinary(providerId, {
            exec: this.options.exec,
            platform: this.options.platform,
            preference: this.options.runtime,
            distro: this.options.distro,
            configuredPath: customAccount?.binaryPath ?? undefined,
            managedCliRoot: this.managedCliRoot(),
          });
        }

        if (providerId === "muse") {
          return {
            id: providerId,
            displayName: descriptor.displayName,
            vendorName: descriptor.vendorName,
            subscriptionSummary: descriptor.subscriptionSummary,
            binaryName: descriptor.binaryName,
            serveArgs: descriptor.serveArgs,
            loginArgs: descriptor.loginArgs,
            installDocsUrl: descriptor.installDocsUrl,
            usageDashboardUrl: descriptor.usageDashboardUrl,
            autoProvision: this.options.platform === "linux",
            supportsInAppLogin: true,
            capabilities: {
              ...descriptor.capabilities,
              quotaSupport: mapQuotaSupportForUi(descriptor.capabilities.quotaSupport),
            },
            binary: probe,
            ambientKeyOverrides: ambient,
            defaultAuth: {
              state: museDefault.hasLogin === true ? "authenticated" : museDefault.hasLogin === false ? "unauthenticated" : "unknown",
              summary: museDefault.email ? `Signed in as ${museDefault.email}` : (museDefault.hasLogin ? "Signed in" : null),
              email: museDefault.email,
              planTier: null,
              authMethod: "device-code",
            },
            accounts: museAccounts,
          };
        }

        const defaultAuth =
          providerId === "api"
            ? await isolator.probeAuthStatus({
                providerId: "api",
                accountId: accountsForProvider[0]?.id ?? null,
                account: accountsForProvider[0] ?? null,
                binaryAvailable: true,
              })
            : await isolator.probeAuthStatus({
                providerId,
                accountId: null,
                account: null,
                binaryAvailable: probe.available,
                binaryPath: probe.binaryPath,
                nodeEntryPath: probe.nodeEntryPath,
                runtime: probe.runtime,
                distro: probe.distro,
                platform: this.options.platform,
                exec: this.options.exec,
                refresh,
              });

        const accountViews = await Promise.all(
          accountsForProvider.map(async (acc) => {
            const auth = await isolator.probeAuthStatus({
              providerId,
              accountId: acc.id,
              account: acc,
              binaryAvailable: Boolean(acc.binaryPath) || probe.available,
              binaryPath: acc.binaryPath ?? probe.binaryPath,
              nodeEntryPath: acc.binaryPath ? null : probe.nodeEntryPath,
              runtime: (acc.runtimeOverride as MuseRuntime | null) ?? probe.runtime,
              distro: probe.distro,
              platform: this.options.platform,
              exec: this.options.exec,
              refresh,
            });
            return {
              ...this.providerAccountView(acc),
              auth,
            };
          }),
        );

        return {
          id: providerId,
          displayName:
            providerId.startsWith("acp:") && accountsForProvider[0]
              ? accountsForProvider[0].name
              : descriptor.displayName,
          vendorName: descriptor.vendorName,
          subscriptionSummary: descriptor.subscriptionSummary,
          binaryName: descriptor.binaryName,
          serveArgs: descriptor.serveArgs,
          loginArgs: descriptor.loginArgs,
          installDocsUrl: descriptor.installDocsUrl,
          usageDashboardUrl: descriptor.usageDashboardUrl,
          autoProvision: this.providerCliInstaller.canInstall(providerId),
          supportsInAppLogin: Boolean((descriptor.loginArgs && descriptor.loginArgs.length > 0) || descriptor.acpAuthMethodId),
          capabilities: {
            ...descriptor.capabilities,
            quotaSupport: mapQuotaSupportForUi(descriptor.capabilities.quotaSupport),
          },
          binary: probe,
          ambientKeyOverrides: ambient,
          defaultAuth,
          accounts: accountViews,
        };
      }),
    );

    return {
      providers,
      accounts: allStoredAccounts.map((acc) => this.providerAccountView(acc)),
      ambientKeyOverrides,
      remoteDeployment: !isLoopbackBind(this.options.host),
      license: "AGPL-3.0-only",
      sourceOfferUrl: "https://github.com/aleff-ferreira/ancilla",
    };
  }

  private isHostIdle(managed: ManagedHost): boolean {
    for (const [sessionId, live] of this.live) {
      if (
        live.turnHost === managed.key &&
        (live.activeTurnId || live.pendingApprovals.size > 0 || live.pendingInputs.size > 0)
      ) {
        return false;
      }
      if (this.sessionHosts.get(sessionId) === managed.key && this.isBusy(sessionId)) {
        return false;
      }
    }
    return true;
  }

  private syncVoiceToAssistantModel(): void {
    try {
      const hasPersistedVoice =
        this.options.dataDir !== ":memory:" && existsSync(join(this.options.dataDir, "voice.json"));
      if (!this.voiceService && !hasPersistedVoice) return;
      const voice = this.voiceFor();
      const brain = voice.settings.get().brain;
      if (brain.kind === "muse" && !brain.accountId) {
        voice.updateSettings({ brain: { kind: "assistant" } });
      }
    } catch {
      // Best-effort synchronization when updating the assistant model preference.
    }
  }

  private async isMuseAccountAuthenticated(managed: ManagedHost): Promise<boolean> {
    if (managed.quotaCacheScope !== null) return true;
    const cacheKey = managed.accountId ?? "__default__";
    const cached = this.museCliAuthCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < 60_000) return cached.ok;

    let ok = false;
    try {
      if (managed.accountId !== null) {
        const profile = await this.profiles.getProfile(managed.accountId).catch(() => null);
        if (profile) {
          const id = await this.profiles.identityOf(profile);
          ok = id.hasLogin === true;
        }
      } else {
        const id = await this.defaultLoginIdentity();
        if (id.hasLogin === true) {
          ok = true;
        } else if (id.hasLogin === null) {
          const plan = await this.planMuseExec(["usage", "--json"], null);
          const res = await this.options.exec(plan.command, plan.args, {
            ...(plan.env ? { env: plan.env } : {}),
            timeoutMs: 4_000,
          });
          ok = res.exitCode === 0 && !res.timedOut;
        }
      }
    } catch {
      ok = false;
    }
    this.museCliAuthCache.set(cacheKey, { at: now, ok });
    return ok;
  }

  private resolvePeerHostnameForAccount(account: ProviderAccountRecord | null): string | null {
    if (!account || account.providerId !== "api") return null;
    if (!account.id.startsWith("api-mesh-") || account.id === "api-mesh-local") return null;
    const fleetSnap = this.fleetCache?.value ?? this.fleetPoller?.getLatestSnapshot()?.fleetSnapshot ?? null;
    if (fleetSnap) {
      const slugNeedle = account.id.slice("api-mesh-".length).toLowerCase();
      const matched = fleetSnap.machines.find(
        (m) =>
          !m.isSelf &&
          (m.hostname.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) === slugNeedle ||
            m.id.toLowerCase() === slugNeedle),
      );
      if (matched?.hostname) return matched.hostname;
    }
    const pollerHost = this.fleetPoller
      ?.getLatestSnapshot()
      ?.peerHosts.find((p) => p.accountId === account.id);
    if (pollerHost?.hostname) return pollerHost.hostname;
    const stripped = account.name.replace(/\s*\([^)]*\)\s*$/, "").trim();
    return stripped || account.id.slice("api-mesh-".length);
  }

  private enrichApiModelListWithPeerHostname(raw: unknown, accountId: string | null): unknown {
    if (!accountId || !accountId.startsWith("api-mesh-") || accountId === "api-mesh-local") return raw;
    const acct = this.store.getProviderAccount(accountId);
    const peerHostname = this.resolvePeerHostnameForAccount(acct);
    if (!peerHostname) return raw;
    const rec = asRecord(raw);
    if (!rec || !Array.isArray(rec["models"])) return raw;
    return {
      ...rec,
      models: (rec["models"] as unknown[]).map((item) => {
        const m = asRecord(item);
        if (!m || typeof m["peerHostname"] === "string") return item;
        return { ...m, peerHostname };
      }),
    };
  }

  private async listHostModels(managed: ManagedHost, sessionId?: string): Promise<unknown> {
    const raw = await managed.manager.listModels(sessionId);
    if (managed.providerId === "api") {
      return this.enrichApiModelListWithPeerHostname(raw, managed.accountId);
    }
    if (managed.providerId !== "muse") return raw;
    const rec = asRecord(raw);
    if (!rec || rec["source"] !== "bundledCatalog" || !Array.isArray(rec["models"]) || rec["models"].length > 0) {
      return raw;
    }
    const activeModelId = sessionId ? (this.store.findSession(sessionId)?.session.modelId ?? null) : null;
    const explicitProviderId = str(rec["providerId"]);
    const providerId = explicitProviderId ?? "meta";
    const profileId = str(rec["profileId"]);

    if (managed.museHome) {
      let modelCatalogDir = join(managed.museHome, "model-catalog");
      try {
        const remoteDir = `${managed.museHome.replace(/[\\/]+$/, "")}/model-catalog`;
        modelCatalogDir = resolveUserPath(remoteDir, await this.pathContext(managed.museHome)).local;
      } catch {
        // Fall back to direct path join when museHome is already a local path.
      }
      const enriched = await readCachedMuseCatalog({
        modelCatalogDir,
        providerId: explicitProviderId,
        profileId,
        activeModelId,
      });
      if (enriched) return enriched;
    }

    if (
      !this.hasCustomHostFactory &&
      isMuse1415OrNewer(managed.serverVersion) &&
      (await this.isMuseAccountAuthenticated(managed))
    ) {
      return buildAuthenticatedMuseFallbackCatalog({
        providerId,
        profileId,
        activeModelId,
      });
    }

    return raw;
  }

  private async onLoginCompleted(providerId: ProviderId, accountId: string | null): Promise<void> {
    if (this.closed) {
      return;
    }
    this.providerProbeCache = null;
    if (providerId === "gemini") {
      const account = accountId ? this.store.getProviderAccount(accountId) : null;
      if (!isLegacyGeminiBinaryPath(account?.binaryPath)) {
        this.profilesFor().recordProfileLoginConfirmed(providerId, accountId, "oauth-personal");
      } else {
        this.profilesFor().invalidateAuthCache();
      }
    }
    if (providerId === "muse") {
      this.quotaScopes.delete(accountId);
      this.museCliAuthCache.delete(accountId ?? "__default__");
    }
    const matching = [...this.hosts.values()].filter(
      (h) => h.providerId === providerId && h.accountId === accountId,
    );
    const idleHosts: ManagedHost[] = [];
    for (const host of matching) {
      this.staleAfterLoginHosts.add(host);
      if (this.isHostIdle(host)) {
        idleHosts.push(host);
      }
    }
    await Promise.all(
      idleHosts.map(async (managed) => {
        await this.closeHost(managed);
        this.forgetHost(managed, "Refreshing host after sign-in.");
      }),
    );
    this.emit("ancilla", { type: "login-completed", providerId, accountId });
  }

  private async oneShotListModels(
    providerId: ProviderId,
    accountId: string | null,
  ): Promise<{ models: unknown; hostVersion: string | null }> {
    const token: StartToken = { handle: null, abandoned: false, closing: false };
    const tempKey = `__probe__:${providerId}:${accountId ?? ""}:${randomUUID()}`;
    const managed =
      providerId === "muse"
        ? await this.spawnHost(tempKey, "", accountId, token)
        : await this.spawnProviderHost(tempKey, "", accountId, providerId, token);
    this.hosts.delete(tempKey);
    try {
      const models = await this.listHostModels(managed, undefined);
      return { models, hostVersion: managed.serverVersion };
    } finally {
      await this.closeHost(managed);
    }
  }

  private async resolveLiveModelCatalog(
    providerId: ProviderId,
    accountId: string | null,
    force = false,
  ): Promise<{ models: unknown; hostVersion: string | null }> {
    const recycleStaleListingHost = async (): Promise<"ready" | "busy"> => {
      const listingKey = this.hostKey("", accountId, providerId);
      const existing = this.hosts.get(listingKey);
      if (existing && (this.staleAfterLoginHosts.has(existing) || force)) {
        if (this.isHostIdle(existing)) {
          await this.closeHost(existing);
          this.forgetHost(existing, force ? "Refreshing model catalog." : "Refreshing host after sign-in.");
          return "ready";
        }
        return "busy";
      }
      return "ready";
    };

    if (providerId === "muse") {
      if (!this.hasCustomHostFactory) {
        const env = await this.environment(false);
        if (!env.museFound) {
          return { models: this.staticModelCatalog("muse", accountId), hostVersion: null };
        }
      }
      if (force) {
        this.museCliAuthCache.delete(accountId ?? "__default__");
      }
      if (!force) {
        const candidate = accountId ? await this.runningHostOf(accountId, "muse") : null;
        if (candidate && !this.staleAfterLoginHosts.has(candidate)) {
          return { models: await this.listHostModels(candidate, undefined), hostVersion: candidate.serverVersion };
        }
      }
      if ((await recycleStaleListingHost()) === "busy") {
        return this.oneShotListModels("muse", accountId);
      }
      const host = await this.hostFor("", accountId, "muse");
      return { models: await this.listHostModels(host, undefined), hostVersion: host.serverVersion };
    }

    if (providerId === "api") {
      if (force) {
        const candidate = accountId ? await this.runningHostOf(accountId, "api") : null;
        if (candidate?.handle instanceof ApiAgentHost) {
          candidate.handle.clearModelCache();
        }
      } else {
        const candidate = accountId ? await this.runningHostOf(accountId, "api") : null;
        if (candidate && !this.staleAfterLoginHosts.has(candidate)) {
          return {
            models: this.enrichApiModelListWithPeerHostname(await candidate.manager.listModels(undefined), accountId),
            hostVersion: candidate.serverVersion,
          };
        }
      }
      if ((await recycleStaleListingHost()) === "busy") {
        const oneShot = await this.oneShotListModels("api", accountId);
        return {
          ...oneShot,
          models: this.enrichApiModelListWithPeerHostname(oneShot.models, accountId),
        };
      }
      const host = await this.hostFor("", accountId, "api");
      return {
        models: this.enrichApiModelListWithPeerHostname(await host.manager.listModels(undefined), accountId),
        hostVersion: host.serverVersion,
      };
    }

    const descriptor = descriptorForProvider(providerId);
    let account: ProviderAccountRecord | null = null;
    if (accountId !== null) {
      account = this.store.getProviderAccount(accountId);
      if (!account || account.providerId !== providerId) {
        throw new HttpError(400, `Unknown ${descriptor.displayName} account "${accountId}".`);
      }
    }

    if (!force) {
      const running = accountId
        ? await this.runningHostOf(accountId, providerId)
        : ([...this.hosts.values()].find(
            (h) => h.providerId === providerId && h.accountId === null && !this.staleAfterLoginHosts.has(h),
          ) ?? null);
      const freshRunning = running && !this.staleAfterLoginHosts.has(running) ? running : null;

      if (freshRunning) {
        return { models: await freshRunning.manager.listModels(undefined), hostVersion: freshRunning.serverVersion };
      }
    }

    if ((await recycleStaleListingHost()) === "busy") {
      return this.oneShotListModels(providerId, accountId);
    }

    if (this.providerHostFactory) {
      const host = await this.hostFor("", accountId, providerId);
      return { models: await host.manager.listModels(undefined), hostVersion: host.serverVersion };
    }

    const cachedProbes = await this.probeProvidersCached(force);
    let probe = cachedProbes[providerId];
    if (!probe || account?.binaryPath || account?.runtimeOverride) {
      probe = await probeProviderBinary(providerId, {
        exec: this.options.exec,
        platform: this.options.platform,
        preference: (account?.runtimeOverride as RuntimePreference | null) ?? this.options.runtime,
        distro: this.options.distro,
        configuredPath: account?.binaryPath ?? undefined,
        managedCliRoot: this.managedCliRoot(),
      });
    }
    if (!probe.available && !account?.binaryPath) {
      return { models: this.staticModelCatalog(providerId, accountId), hostVersion: null };
    }

    const auth = await this.profilesFor().probeAuthStatus({
      providerId,
      accountId,
      account,
      binaryAvailable: true,
      binaryPath: account?.binaryPath ?? probe.binaryPath,
      nodeEntryPath: account?.binaryPath ? null : probe.nodeEntryPath,
      runtime: (account?.runtimeOverride as MuseRuntime | null) ?? probe.runtime,
      distro: probe.distro,
      platform: this.options.platform,
      exec: this.options.exec,
      refresh: force,
    });
    if (providerId !== "claude" && (auth.state === "unauthenticated" || auth.state === "missing-key")) {
      return { models: this.staticModelCatalog(providerId, accountId), hostVersion: probe.version };
    }

    try {
      const host = await this.hostFor("", accountId, providerId);
      return {
        models: await host.manager.listModels(undefined),
        hostVersion: host.serverVersion ?? probe.version,
      };
    } catch {
      return { models: this.staticModelCatalog(providerId, accountId), hostVersion: probe.version };
    }
  }

  private staticModelCatalog(providerId: ProviderId, accountId: string | null): Record<string, unknown> {
    const descriptor = descriptorForProvider(providerId);
    const account = accountId ? this.store.getProviderAccount(accountId) : null;
    const defaultId = account?.defaultModelId ?? descriptor.fallbackModels[0]?.modelId ?? null;
    const seen = new Set<string>();
    const models: Record<string, unknown>[] = [];
    for (const seed of descriptor.fallbackModels) {
      seen.add(seed.modelId);
      const active = seed.modelId === defaultId;
      const knownMeta = extractKnownModelMeta(seed.modelId);
      const rawEfforts = seed.supportedReasoningEfforts ?? knownMeta?.supportedReasoningEfforts;
      const supportedEfforts = rawEfforts ? [...rawEfforts] : [];
      const contextWindowTokens = seed.contextWindowTokens ?? knownMeta?.contextLength ?? null;
      const defaultReasoningEffort =
        seed.defaultReasoningEffort !== undefined
          ? seed.defaultReasoningEffort
          : (knownMeta?.defaultReasoningEffort ?? null);
      const supportsTools = seed.supportsTools !== undefined ? seed.supportsTools : knownMeta?.supportsTools;
      const isConversational = seed.isConversational !== undefined ? seed.isConversational : knownMeta?.isConversational;
      const modelFamily = seed.modelFamily !== undefined ? seed.modelFamily : knownMeta?.modelFamily;
      const hasVision = seed.hasVision !== undefined ? seed.hasVision : knownMeta?.hasVision;
      const parallelSlots = seed.parallelSlots !== undefined ? seed.parallelSlots : knownMeta?.parallelSlots;
      models.push({
        modelId: seed.modelId,
        displayLabel: seed.displayLabel,
        description: seed.description ?? knownMeta?.description ?? null,
        providerId,
        profileId: accountId,
        isActive: active,
        isDefault: active,
        contextLimit: contextWindowTokens,
        contextWindowTokens,
        variants: rawEfforts ? [...rawEfforts] : null,
        reasoningEffortVariants: rawEfforts ? [...rawEfforts] : null,
        supportedReasoningEfforts: supportedEfforts,
        defaultReasoningEffort,
        ...(supportsTools !== undefined ? { supportsTools } : {}),
        ...(isConversational !== undefined ? { isConversational } : {}),
        ...(modelFamily !== undefined ? { modelFamily } : {}),
        ...(hasVision !== undefined ? { hasVision } : {}),
        ...(parallelSlots !== undefined ? { parallelSlots } : {}),
      });
    }
    if (account) {
      for (const customId of account.customModels) {
        if (seen.has(customId)) continue;
        seen.add(customId);
        const active = customId === defaultId;
        const knownMeta = extractKnownModelMeta(customId);
        const rawEfforts = knownMeta?.supportedReasoningEfforts;
        const supportedEfforts = rawEfforts ? [...rawEfforts] : [];
        const contextWindowTokens = knownMeta?.contextLength ?? null;
        models.push({
          modelId: customId,
          displayLabel: knownMeta?.displayName ?? customId,
          description: knownMeta?.description ?? null,
          providerId,
          profileId: accountId,
          isActive: active,
          isDefault: active,
          contextLimit: contextWindowTokens,
          contextWindowTokens,
          variants: rawEfforts ? [...rawEfforts] : null,
          reasoningEffortVariants: rawEfforts ? [...rawEfforts] : null,
          supportedReasoningEfforts: supportedEfforts,
          defaultReasoningEffort: knownMeta?.defaultReasoningEffort ?? null,
          ...(knownMeta?.supportsTools !== undefined ? { supportsTools: knownMeta.supportsTools } : {}),
          ...(knownMeta?.isConversational !== undefined ? { isConversational: knownMeta.isConversational } : {}),
          ...(knownMeta?.modelFamily !== undefined ? { modelFamily: knownMeta.modelFamily } : {}),
          ...(knownMeta?.hasVision !== undefined ? { hasVision: knownMeta.hasVision } : {}),
          ...(knownMeta?.parallelSlots !== undefined ? { parallelSlots: knownMeta.parallelSlots } : {}),
        });
      }
    }
    if (models.length > 0 && !models.some((m) => m["isDefault"] === true)) {
      models[0]!["isDefault"] = true;
      models[0]!["isActive"] = true;
    }
    return {
      source: "bundledCatalog",
      providerId,
      profileId: accountId,
      models,
    };
  }

  private async spawnProviderHost(
    key: string,
    cwd: string,
    accountId: string | null,
    providerId: ProviderId,
    token: StartToken,
    hostPosture: HostPosture = "coding",
  ): Promise<ManagedHost> {
    const descriptor = descriptorForProvider(providerId);
    const label = descriptor.displayName;
    const isolator = this.profilesFor();

    let account: ProviderAccountRecord | null = null;
    if (accountId !== null) {
      account = this.store.getProviderAccount(accountId);
      if (!account || account.providerId !== providerId) {
        throw new HttpError(400, `Unknown ${label} account "${accountId}".`);
      }
    } else if (providerId === "api") {
      throw new HttpError(400, "Choose a configured API endpoint for this thread.");
    }

    const quotaScope = `provider-quota:${providerId}:${account?.id ?? accountId ?? "default"}`;
    const savedQuota = this.store.getSubscriptionUsage(quotaScope);
    if (savedQuota && !this.providerUsageByKey.has(`${providerId}::${account?.id ?? accountId ?? "default"}`)) {
      this.providerUsageByKey.set(`${providerId}::${account?.id ?? accountId ?? "default"}`, savedQuota);
    }

    let target: ServeTarget;
    let handle: HostHandle | null | undefined = null;

    if (providerId === "api") {
      const effectiveUrl = account?.apiBaseUrl ?? "https://api.openai.com/v1";
      target = {
        command: "http-api",
        args: [account?.apiKind ?? "openai", effectiveUrl],
        cwd: cwd || process.cwd(),
      };
      this.assertStartWanted(token, label);
      if (this.providerHostFactory) {
        handle = this.providerHostFactory({ providerId, accountId: account?.id ?? accountId, cwd, target });
      }
      if (!handle) {
        if (!account) {
          throw new HttpError(400, "Add an API or local model endpoint in Settings -> Providers first.");
        }
        const peerHostname = this.resolvePeerHostnameForAccount(account);
        handle = new ApiAgentHost({
          accountName: account.name,
          ...(peerHostname ? { peerHostname } : {}),
          apiKind: account.apiKind ?? "openai",
          baseUrl: effectiveUrl,
          local: this.isLocalApiAccount(account),
          resolveApiKey: () => this.resolveAccountApiKey(account),
          defaultModelId: account.defaultModelId,
          customModels: account.customModels,
          journal: this.store.sessionJournal(),
          isControlSession: (id) => this.researchControlSessions.has(id) || this.orchestratorControlSessions.has(id),
          projectForSession: id => this.assistantScope(id).project ?? "",
          machineControl: () => (this.closed ? null : this.machineControlFor()),
          workingMemoryCompactor: (sess, prefix, project) =>
            this.assistantFor(false)?.workingMemory.compactChatHistory({
              sessionId: sess.sessionId,
              project,
              providerId: "api",
              reason: "compaction_75pct",
              droppedMessages: prefix,
            }) ?? null,
        });
      }
    } else {
      let probe: ProviderBinaryProbe | null = null;
      if (!this.providerHostFactory) {
        probe = await probeProviderBinary(providerId, {
          exec: this.options.exec,
          platform: this.options.platform,
          preference: (account?.runtimeOverride as RuntimePreference | null) ?? this.options.runtime,
          distro: this.options.distro,
          configuredPath: account?.binaryPath ?? undefined,
          managedCliRoot: this.managedCliRoot(),
        });
        if (!probe.available && !account?.binaryPath && this.providerCliInstaller.canInstall(providerId)) {
          try {
            await this.providerCliInstaller.ensureInstalled(providerId);
            this.providerProbeCache = null;
            probe = await probeProviderBinary(providerId, {
              exec: this.options.exec,
              platform: this.options.platform,
              preference: (account?.runtimeOverride as RuntimePreference | null) ?? this.options.runtime,
              distro: this.options.distro,
              managedCliRoot: this.managedCliRoot(),
            });
          } catch (installErr) {
            const detail = installErr instanceof Error ? installErr.message : String(installErr);
            throw new HttpError(503, `Could not set up ${label} automatically: ${detail}`);
          }
        }
        if (!probe.available && !account?.binaryPath) {
          const docsHint = descriptor.installDocsUrl ? ` See ${descriptor.installDocsUrl}.` : "";
          throw new HttpError(
            503,
            `${label} CLI (${descriptor.binaryName ?? providerId}) is not installed or not on PATH.${docsHint}`,
          );
        }
      }
      const runtime =
        (account?.runtimeOverride as MuseRuntime | null) ??
        (probe && probe.runtime !== "builtin" ? probe.runtime : (this.options.platform === "win32" ? "native" : "posix"));
      const isOrchestratorPosture = hostPosture === "orchestrator-ro" || hostPosture === "orchestrator-rw";
      const effectiveBinary = account?.binaryPath ?? probe?.binaryPath ?? null;
      const legacyGemini = providerId === "gemini" && isLegacyGeminiBinaryPath(effectiveBinary);
      const customServeArgs =
        account && account.customArgs.length > 0
          ? account.customArgs
          : legacyGemini
            ? ["--acp"]
            : null;
      const plan = planProviderServe({
        providerId,
        platform: this.options.platform,
        runtime,
        distro: probe?.distro ?? this.wslDistro(),
        binaryPath: effectiveBinary,
        nodeEntryPath: account?.binaryPath ? null : (probe?.nodeEntryPath ?? null),
        customArgs: customServeArgs,
        cwd: this.spawnCwdFor(cwd),
        sandboxDisabled: isOrchestratorPosture ? false : this.store.getSandboxSettings().disabled,
        yoloEnabled: isOrchestratorPosture ? false : this.store.getYoloSettings().enabled,
      });
      if (providerId === "gemini" && !legacyGemini && accountId !== null) {
        const profileDir = isolator.profileDir(providerId, accountId);
        if (profileDir) {
          const targetDir = plan.viaWsl ? safeWslPath(profileDir) : profileDir;
          plan.args = appendAntigravityGeminiDirArg(plan.args, targetDir);
        }
      }
      if (providerId === "copilot" && hostPosture === "orchestrator-ro") {
        plan.args.push("--deny-tool", "write", "--deny-tool", "shell", "--deny-tool", "url");
      }
      const env = isolator.buildCliEnv({
        providerId,
        accountId,
        account,
        viaWsl: plan.viaWsl,
      });
      const boundAddr = this.server?.address();
      const mcpPort = boundAddr && typeof boundAddr === "object" ? boundAddr.port : this.options.port;
      const mcpEnv: Record<string, string> =
        !isOrchestratorPosture && mcpPort > 0
          ? {
              ANCILLA_ASSISTANT_MCP_URL: `http://127.0.0.1:${mcpPort}/api/assistant/mcp`,
              ANCILLA_ASSISTANT_MCP_TOKEN: this.assistantMcpToken,
            }
          : {};
      if (providerId === "codex" && !isOrchestratorPosture && mcpPort > 0) {
        const mcpUrl = `http://127.0.0.1:${mcpPort}/api/assistant/mcp`;
        if (!plan.args.some((a) => a.includes("mcp_servers.ancilla_assistant"))) {
          plan.args.push(
            "-c",
            `mcp_servers.ancilla_assistant.url=${JSON.stringify(mcpUrl)}`,
            "-c",
            'mcp_servers.ancilla_assistant.bearer_token_env_var="ANCILLA_ASSISTANT_MCP_TOKEN"',
          );
        }
      }
      const baseCliEnv = Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );
      if (plan.viaWsl && !isOrchestratorPosture && mcpPort > 0) {
        const existingWslEnv = baseCliEnv["WSLENV"] ? `${baseCliEnv["WSLENV"]}:` : "";
        baseCliEnv["WSLENV"] = `${existingWslEnv}ANCILLA_ASSISTANT_MCP_URL/u:ANCILLA_ASSISTANT_MCP_TOKEN/u`;
      }
      target = {
        command: plan.command,
        args: plan.args,
        cwd: plan.cwd,
        env: {
          ...baseCliEnv,
          ...mcpEnv,
        },
      };
      this.assertStartWanted(token, label);
      if (this.providerHostFactory) {
        handle = this.providerHostFactory({ providerId, accountId, cwd, target });
      }
      if (!handle) {
        handle = createCliAgentHost(
          {
            providerId,
            target,
            journal: this.store.sessionJournal(),
            initialUsage: savedQuota,
          },
          {
            startTimeoutMs: this.hostStartTimeoutMs,
            log: (line) => this.log(line),
          },
        );
      }
    }

    token.handle = handle;
    let started: { fingerprintWarning?: unknown; initializeResult?: unknown } | null;
    try {
      started = (await handle.start(ANCILLA_VERSION)) as typeof started;
    } catch (error) {
      this.assertStartWanted(token, label);
      this.lastHostError = error instanceof Error ? error.message : String(error);
      this.emit("ancilla", { type: "host", key, providerId, providerName: label, state: "failed", message: this.lastHostError });
      if (error instanceof HostStartTimeoutError) {
        throw new HttpError(504, `Could not start ${label}: ${this.lastHostError}`);
      }
      throw new HttpError(502, `Could not start ${label}: ${this.lastHostError}`);
    }
    if (token.abandoned || this.closed) {
      if (!token.closing) {
        token.closing = true;
        closeInBackground(handle);
      }
      this.assertStartWanted(token, label);
    }
    this.lastHostError = null;
    this.fingerprints.set(key, started?.fingerprintWarning ?? null);
    const manager = new SessionManager(handle.connection, {
      providerId,
      capabilities: handle.capabilities ?? capabilitiesForProvider(providerId),
    });
    manager.onNotification((notification) => {
      if (notification.method === "usage/changed" && this.hosts.get(key)?.handle !== handle) return;
      this.forward(key, notification, handle);
    });
    manager.onProtocolError((error) => {
      this.protocolErrors += 1;
      this.lastProtocolError = error instanceof Error ? error.message : String(error);
      this.log(`protocol error on host ${key}: ${this.lastProtocolError}`);
    });
    const serverInfo = asRecord(asRecord(started?.initializeResult)?.["serverInfo"]);
    const managed: ManagedHost = {
      quotaCacheScope: quotaScope,
      quotaAccountGeneration: 0,
      key,
      providerId,
      accountId: account?.id ?? accountId,
      target,
      handle,
      manager,
      serverVersion: serverInfo ? str(serverInfo["version"]) : null,
      museHome: null,
      startedAt: nowIso(),
    };
    handle.onExit?.((exit) => this.hostExited(managed, exit));
    this.hosts.set(key, managed);
    return managed;
  }

  private async runProviderLogin(
    providerId: ProviderId,
    accountId: string | null,
    generation: number,
    options: { codeFlow?: boolean; remoteClient?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    if (providerId === "api") {
      throw new HttpError(400, "API providers authenticate with an API key in Settings -> Providers.");
    }
    const descriptor = descriptorForProvider(providerId);
    const account = accountId ? this.store.getProviderAccount(accountId) : null;
    if (accountId && (!account || account.providerId !== providerId)) {
      throw new HttpError(400, `Unknown ${descriptor.displayName} account "${accountId}".`);
    }

    const key = `provider:${providerId}:${accountId ?? ""}`;
    const probe = await probeProviderBinary(providerId, {
      exec: this.options.exec,
      platform: this.options.platform,
      preference: (account?.runtimeOverride as RuntimePreference | null) ?? this.options.runtime,
      distro: this.options.distro,
      configuredPath: account?.binaryPath ?? undefined,
      managedCliRoot: this.managedCliRoot(),
    });

    if (this.closed || this.loginStartGenerations.get(key) !== generation) {
      throw new HttpError(409, "A newer sign-in request replaced this one.");
    }

    const previousAttempt = this.loginAttempts.get(key);
    if (previousAttempt?.abortPrepare) {
      previousAttempt.abortPrepare.abort();
    }
    const previousChild = this.loginChildren.get(key);
    if (previousChild) {
      previousChild.kill();
      this.loginChildren.delete(key);
    }

    if (!probe.available && !account?.binaryPath) {
      if (!this.providerCliInstaller.canInstall(providerId)) {
        throw new HttpError(
          503,
          `${descriptor.displayName} (${descriptor.binaryName ?? providerId}) is not available on this host.`,
        );
      }
      const abortPrepare = new AbortController();
      const attempt = {
        loginId: randomUUID(),
        status: "preparing" as "preparing" | "waiting" | "interactive" | "done" | "error",
        message: `Setting up ${descriptor.displayName} automatically… You'll be asked to sign in in a moment.`,
        url: null as string | null,
        code: null as string | null,
        needsCodeInput: false,
        canSwitchToCodeFlow: false,
        terminalCommand: "",
        abortPrepare: abortPrepare as AbortController | undefined,
        waiters: [] as (() => void)[],
      };
      this.loginAttempts.set(key, attempt);

      void (async () => {
        try {
          await this.providerCliInstaller.ensureInstalled(providerId, {
            signal: abortPrepare.signal,
            onProgress: (msg) => {
              if (attempt.status === "preparing") {
                attempt.message = msg;
              }
            },
          });
          if (
            this.closed ||
            abortPrepare.signal.aborted ||
            this.loginStartGenerations.get(key) !== generation ||
            attempt.status !== "preparing"
          ) {
            return;
          }
          this.providerProbeCache = null;
          const readyProbe = await probeProviderBinary(providerId, {
            exec: this.options.exec,
            platform: this.options.platform,
            preference: (account?.runtimeOverride as RuntimePreference | null) ?? this.options.runtime,
            distro: this.options.distro,
            managedCliRoot: this.managedCliRoot(),
          });
          if (
            this.closed ||
            abortPrepare.signal.aborted ||
            this.loginStartGenerations.get(key) !== generation ||
            attempt.status !== "preparing"
          ) {
            return;
          }
          attempt.abortPrepare = undefined;
          if (!readyProbe.available) {
            attempt.status = "error";
            attempt.message = `${descriptor.displayName} finished setting up, but could not be verified. Choose Try again.`;
            return;
          }
          attempt.message = `Starting ${descriptor.displayName} sign-in…`;
          await this.launchProviderLoginProcess({
            key,
            providerId,
            accountId,
            account,
            probe: readyProbe,
            generation,
            attempt,
            codeFlow: options.codeFlow === true,
            remoteClient: options.remoteClient === true,
          }).catch((err) => {
            if (attempt.status === "waiting" || attempt.status === "preparing") {
              attempt.status = "error";
              attempt.message = err instanceof Error ? err.message : String(err);
            }
          });
        } catch (err) {
          if (attempt.status === "preparing" && !abortPrepare.signal.aborted) {
            const detail = err instanceof Error ? err.message : String(err);
            attempt.status = "error";
            attempt.message = `Could not set up ${descriptor.displayName} automatically: ${detail}`;
          }
        }
      })();

      return {
        status: "preparing",
        url: null,
        code: null,
        needsCodeInput: false,
        canSwitchToCodeFlow: false,
        loginId: attempt.loginId,
        terminalCommand: "",
        message: attempt.message,
      };
    }

    const attempt = {
      loginId: randomUUID(),
      status: "waiting" as "preparing" | "waiting" | "interactive" | "done" | "error",
      message: undefined as string | undefined,
      url: null as string | null,
      code: null as string | null,
      needsCodeInput: false,
      canSwitchToCodeFlow: false,
      terminalCommand: "",
      waiters: [] as (() => void)[],
    };
    this.loginAttempts.set(key, attempt);
    return this.launchProviderLoginProcess({
      key,
      providerId,
      accountId,
      account,
      probe,
      generation,
      attempt,
      codeFlow: options.codeFlow === true,
      remoteClient: options.remoteClient === true,
    });
  }

  private async launchProviderLoginProcess(ctx: {
    key: string;
    providerId: ProviderId;
    accountId: string | null;
    account: ProviderAccountRecord | null;
    probe: ProviderBinaryProbe;
    generation: number;
    attempt: {
      loginId: string;
      status: "preparing" | "waiting" | "interactive" | "done" | "error";
      message?: string;
      url?: string | null;
      code?: string | null;
      needsCodeInput?: boolean;
      canSwitchToCodeFlow?: boolean;
      terminalCommand?: string;
      waiters?: (() => void)[];
    };
    codeFlow: boolean;
    remoteClient?: boolean;
    retriedCodeFlow?: boolean;
  }): Promise<Record<string, unknown>> {
    const { key, providerId, accountId, account, probe, generation, attempt } = ctx;
    const descriptor = descriptorForProvider(providerId);
    const isolator = this.profilesFor();
    const runtime =
      (account?.runtimeOverride as MuseRuntime | null) ??
      (probe.runtime !== "builtin" ? probe.runtime : "posix");
    const viaWsl = this.options.platform === "win32" && runtime === "wsl";
    const env = isolator.buildCliEnv({ providerId, accountId, account, viaWsl });
    const loginEnv = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    const remoteDeployment = !isLoopbackBind(this.options.host) || ctx.remoteClient === true;
    const headlessPosix =
      this.options.platform !== "win32" &&
      this.options.platform !== "darwin" &&
      !process.env["DISPLAY"] &&
      !process.env["WAYLAND_DISPLAY"];
    const envDisablesBrowser =
      Boolean(process.env["CI"]) ||
      process.env["DEBIAN_FRONTEND"] === "noninteractive" ||
      process.env["BROWSER"] === "www-browser" ||
      (Boolean(process.env["SSH_CONNECTION"]) && this.options.platform !== "linux");

    const appendWslVar = (name: string) => {
      const currentWslEnv = loginEnv["WSLENV"]?.trim();
      const entries = currentWslEnv ? currentWslEnv.split(":").filter(Boolean) : [];
      if (!entries.some((e) => e === name || e.startsWith(`${name}/`))) {
        entries.push(name);
      }
      loginEnv["WSLENV"] = entries.join(":");
    };

    const effectiveBinaryPath = account?.binaryPath ?? probe.binaryPath ?? null;
    const legacyGemini = providerId === "gemini" && isLegacyGeminiBinaryPath(effectiveBinaryPath);
    const isAntigravityGemini = providerId === "gemini" && !legacyGemini;
    const acpAuthMethodId = descriptor.acpAuthMethodId ?? null;
    const hasAcpAuthMethod = Boolean(acpAuthMethodId);
    const useCodeFlow = hasAcpAuthMethod && (ctx.codeFlow || viaWsl || headlessPosix || remoteDeployment || envDisablesBrowser);
    // Antigravity (`agy`) uses `agy acp` JSON-RPC for browser OAuth, and `agy acp --login` for code-flow/headless OAuth.
    // Legacy `gemini` uses `gemini --acp` JSON-RPC with NO_BROWSER=true for both modes.
    const isAcpOAuth = hasAcpAuthMethod && (!isAntigravityGemini || !useCodeFlow);

    if (hasAcpAuthMethod) {
      if (useCodeFlow) {
        loginEnv["NO_BROWSER"] = "true";
        if (viaWsl) appendWslVar("NO_BROWSER");
        if (isAntigravityGemini) {
          loginEnv["BROWSER"] = "/bin/true";
          if (viaWsl) appendWslVar("BROWSER");
        }
      } else {
        delete loginEnv["NO_BROWSER"];
      }
    } else if (viaWsl || headlessPosix || remoteDeployment) {
      loginEnv["BROWSER"] = "/bin/true";
      if (viaWsl) appendWslVar("BROWSER");
    }

    const binaryDisplay = account?.binaryPath ?? probe.binaryPath ?? descriptor.binaryName ?? providerId;
    const profileDir = accountId ? isolator.profileDir(providerId, accountId) : null;
    const targetProfileDir = profileDir ? (viaWsl ? safeWslPath(profileDir) : profileDir) : null;
    const envPrefix =
      profileDir && providerId === "codex"
        ? `CODEX_HOME="${profileDir}" `
        : profileDir && providerId === "claude"
          ? `CLAUDE_CONFIG_DIR="${profileDir}" `
          : profileDir && legacyGemini
            ? `GEMINI_CLI_HOME="${profileDir}" `
            : profileDir && providerId === "copilot"
              ? `COPILOT_HOME="${profileDir}" `
              : "";
    const baseLoginArgs = descriptor.loginArgs;
    const loginArgs =
      providerId === "codex" &&
      remoteDeployment &&
      baseLoginArgs &&
      baseLoginArgs.length === 1 &&
      baseLoginArgs[0] === "login"
        ? ["login", "--device-auth"]
        : isAntigravityGemini
          ? appendAntigravityGeminiDirArg([...(baseLoginArgs ?? ["acp", "--login"])], targetProfileDir)
          : baseLoginArgs;
    const terminalCommand = loginArgs && loginArgs.length > 0
      ? `${envPrefix}${binaryDisplay} ${loginArgs.join(" ")}`
      : `${envPrefix}${binaryDisplay}`;
    attempt.terminalCommand = terminalCommand;

    if (this.closed || this.loginStartGenerations.get(key) !== generation) {
      throw new HttpError(409, "A newer sign-in request replaced this one.");
    }

    if (!isAcpOAuth && (!loginArgs || loginArgs.length === 0)) {
      attempt.status = "interactive";
      attempt.message = `Run \`${terminalCommand}\` in a terminal once to complete interactive sign-in.`;
      return {
        status: "interactive",
        url: null,
        code: null,
        needsCodeInput: false,
        canSwitchToCodeFlow: false,
        loginId: attempt.loginId,
        terminalCommand,
        message: attempt.message,
      };
    }

    const baseServeArgs = legacyGemini ? ["--acp"] : [...descriptor.serveArgs];
    const effectiveArgs = isAcpOAuth
      ? (isAntigravityGemini
          ? appendAntigravityGeminiDirArg(baseServeArgs, targetProfileDir)
          : baseServeArgs)
      : [...(loginArgs ?? [])];
    const plan = planProviderCli({
      providerId,
      platform: this.options.platform,
      runtime,
      distro: probe.distro ?? this.wslDistro(),
      binaryPath: account?.binaryPath ?? probe.binaryPath ?? null,
      nodeEntryPath: account?.binaryPath ? null : (probe.nodeEntryPath ?? null),
      args: effectiveArgs,
    });

    const previous = this.loginChildren.get(key);
    if (previous) {
      previous.kill();
      this.loginChildren.delete(key);
    }

    const notifyWaiters = () => {
      const list = (attempt.waiters ?? []).splice(0, (attempt.waiters ?? []).length);
      for (const fn of list) {
        fn();
      }
    };

    let child: LoginChild;
    try {
      child = this.options.loginSpawn(plan.command, plan.args, { env: loginEnv });
    } catch {
      attempt.status = "error";
      attempt.message = `${descriptor.displayName} could not start sign-in.`;
      throw new HttpError(503, attempt.message);
    }
    this.loginChildren.set(key, child);
    this.providerProbeCache = null;

    return new Promise((resolvePromise, reject) => {
      let settled = false;
      let accumulated = "";
      let stdoutLineBuf = "";
      let acpAuthSent = false;
      let acpCompleted = false;
      let retryingCodeFlow = false;
      let urlSettleTimer: ReturnType<typeof setTimeout> | null = null;
      let browserOpenSettleTimer: ReturnType<typeof setTimeout> | null = null;
      let stderrNotifyTimer: ReturnType<typeof setTimeout> | null = null;
      let completionTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        if (attempt.status === "waiting" || attempt.status === "preparing") {
          attempt.status = "error";
          attempt.message = "Sign-in timed out.";
          notifyWaiters();
        }
        child.kill();
      }, LOGIN_COMPLETE_TIMEOUT_MS);
      completionTimer.unref?.();

      const clearTimers = () => {
        clearTimeout(timer);
        if (urlSettleTimer) {
          clearTimeout(urlSettleTimer);
          urlSettleTimer = null;
        }
        if (browserOpenSettleTimer) {
          clearTimeout(browserOpenSettleTimer);
          browserOpenSettleTimer = null;
        }
        if (stderrNotifyTimer) {
          clearTimeout(stderrNotifyTimer);
          stderrNotifyTimer = null;
        }
      };

      const resolveWaiting = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (attempt.status === "preparing") {
          attempt.status = "waiting";
        }
        resolvePromise({
          status: attempt.status,
          url: attempt.url ?? null,
          code: attempt.code ?? null,
          needsCodeInput: attempt.needsCodeInput ?? false,
          canSwitchToCodeFlow: attempt.canSwitchToCodeFlow ?? false,
          loginId: attempt.loginId,
          terminalCommand,
          ...(attempt.message ? { message: attempt.message } : {}),
        });
      };

      const timer = setTimeout(() => {
        if (settled) return;
        attempt.message = isAcpOAuth
          ? `Waiting for ${descriptor.displayName} sign-in…`
          : `Finish sign-in in your browser or run \`${terminalCommand}\` in a terminal.`;
        if (isAcpOAuth && !useCodeFlow) {
          attempt.canSwitchToCodeFlow = true;
        }
        resolveWaiting();
      }, 12_000);
      timer.unref?.();

      const completeSuccessfully = () => {
        if (acpCompleted) return;
        acpCompleted = true;
        clearTimers();
        if (completionTimer) {
          clearTimeout(completionTimer);
          completionTimer = null;
        }
        if (this.loginChildren.get(key) === child) this.loginChildren.delete(key);
        this.providerProbeCache = null;
        attempt.status = "done";
        attempt.message = undefined;
        notifyWaiters();
        void this.onLoginCompleted(providerId, accountId);
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        if (!settled) {
          settled = true;
          resolvePromise({
            status: "done",
            url: attempt.url ?? null,
            code: attempt.code ?? null,
            needsCodeInput: attempt.needsCodeInput ?? false,
            canSwitchToCodeFlow: false,
            loginId: attempt.loginId,
            terminalCommand,
          });
        }
      };

      const handleAcpJsonLine = (rawLine: string) => {
        const cleaned = rawLine.replace(/\x1b\[[0-9;?<>]*[ -/]*[@-~]/g, "").trim();
        const jsonMatch = /\{\s*"jsonrpc"\s*:\s*"2\.0"/.exec(cleaned);
        if (!jsonMatch) return;
        const candidate = cleaned.slice(jsonMatch.index);
        if (!candidate.endsWith("}")) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(candidate) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg["jsonrpc"] !== "2.0") return;

        if (msg["id"] === 1 && "result" in msg && !acpAuthSent) {
          acpAuthSent = true;
          const resultObj = asRecord(msg["result"]);
          const methods = Array.isArray(resultObj?.["authMethods"]) ? resultObj["authMethods"] : [];
          const hasPreferred = methods.some((m) => asRecord(m)?.["id"] === acpAuthMethodId);
          const methodId = hasPreferred ? acpAuthMethodId! : (acpAuthMethodId ?? "oauth-personal");
          if (child.stdin && !child.stdin.destroyed) {
            const authReq = JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "authenticate",
              params: { methodId },
            });
            child.stdin.write(`${authReq}\n`, "utf8");
          }
          if (!useCodeFlow) {
            attempt.canSwitchToCodeFlow = true;
            attempt.message =
              `Sign-in opened in your browser. Choose your ${descriptor.vendorName} account and approve access — Ancilla will finish automatically.`;
            browserOpenSettleTimer = setTimeout(() => {
              browserOpenSettleTimer = null;
              if (!settled && (attempt.status === "waiting" || attempt.status === "preparing")) {
                resolveWaiting();
              }
            }, 1_500);
            browserOpenSettleTimer.unref?.();
          }
          return;
        }

        if (msg["id"] === 2) {
          if ("error" in msg) {
            const errObj = asRecord(msg["error"]);
            const errMsg = str(errObj?.["message"]) ?? `${descriptor.displayName} authentication failed.`;
            if (!useCodeFlow && !ctx.retriedCodeFlow && /browser|xdg-open|display|ENOENT|open/i.test(errMsg)) {
              retryingCodeFlow = true;
              clearTimers();
              if (completionTimer) {
                clearTimeout(completionTimer);
                completionTimer = null;
              }
              try {
                child.kill();
              } catch {
                /* ignore */
              }
              attempt.message = undefined;
              attempt.canSwitchToCodeFlow = false;
              const fallbackPromise = this.launchProviderLoginProcess({
                ...ctx,
                codeFlow: true,
                retriedCodeFlow: true,
              });
              if (!settled) {
                settled = true;
                resolvePromise(fallbackPromise);
              } else {
                void fallbackPromise.catch((err) => {
                  if (attempt.status === "waiting" || attempt.status === "preparing") {
                    attempt.status = "error";
                    attempt.message = err instanceof Error ? err.message : String(err);
                    notifyWaiters();
                  }
                });
              }
              return;
            }
            clearTimers();
            if (completionTimer) {
              clearTimeout(completionTimer);
              completionTimer = null;
            }
            if (this.loginChildren.get(key) === child) this.loginChildren.delete(key);
            attempt.status = "error";
            attempt.message =
              providerId === "gemini"
                ? formatGoogleAuthError(errMsg, Boolean(account?.binaryPath))
                : errMsg;
            notifyWaiters();
            try {
              child.kill();
            } catch {
              /* ignore */
            }
            if (!settled) {
              settled = true;
              resolvePromise({
                status: "error",
                url: attempt.url ?? null,
                code: attempt.code ?? null,
                needsCodeInput: attempt.needsCodeInput ?? false,
                canSwitchToCodeFlow: false,
                loginId: attempt.loginId,
                terminalCommand,
                message: attempt.message,
              });
            }
            return;
          }
          if ("result" in msg) {
            completeSuccessfully();
          }
        }
      };

      const onData = (chunk: unknown, isStdout: boolean) => {
        if (acpCompleted || retryingCodeFlow) return;
        const text = String(chunk);
        if (isAcpOAuth && isStdout) {
          stdoutLineBuf += text;
          const lines = stdoutLineBuf.split(/\r?\n/);
          stdoutLineBuf = lines.pop() ?? "";
          for (const line of lines) {
            handleAcpJsonLine(line);
            if (acpCompleted || retryingCodeFlow) return;
          }
        }
        accumulated = (accumulated + text).slice(-32_768);
        const parsed = parseProviderLoginOutput(accumulated);
        const prevUrl = attempt.url ?? null;
        if (parsed.url) {
          attempt.url = parsed.url;
          if (
            !prevUrl &&
            (attempt.message?.startsWith("Starting ") || attempt.message?.startsWith("Sign-in opened in your browser"))
          ) {
            attempt.message = undefined;
          }
        }
        if (parsed.code) {
          attempt.code = parsed.code;
        }
        if (parsed.needsCodeInput) {
          attempt.needsCodeInput = true;
          attempt.canSwitchToCodeFlow = false;
          if (attempt.message?.startsWith("Sign-in opened in your browser")) {
            attempt.message = undefined;
          }
        }
        if (isAcpOAuth && parsed.url && parsed.url !== prevUrl && settled && stderrNotifyTimer) {
          clearTimeout(stderrNotifyTimer);
          stderrNotifyTimer = null;
          notifyWaiters();
        }
        if (!settled && attempt.url) {
          if (parsed.urlComplete && (attempt.code !== null || attempt.needsCodeInput)) {
            resolveWaiting();
          } else if (!urlSettleTimer) {
            urlSettleTimer = setTimeout(resolveWaiting, 80);
            urlSettleTimer.unref?.();
          }
        }
      };

      child.stdout.on("data", (chunk: unknown) => onData(chunk, true));
      child.stderr.on("data", (chunk: unknown) => {
        onData(chunk, false);
        if (settled && attempt.status === "waiting") {
          const errMsg = extractLoginFailureMessage(String(chunk));
          if (errMsg) {
            attempt.message = errMsg;
            if (isAcpOAuth) {
              if (stderrNotifyTimer) clearTimeout(stderrNotifyTimer);
              stderrNotifyTimer = setTimeout(() => {
                stderrNotifyTimer = null;
                notifyWaiters();
              }, 120);
              stderrNotifyTimer.unref?.();
            } else {
              notifyWaiters();
            }
          }
        }
      });
      child.on("close", (exitCode) => {
        if (acpCompleted || retryingCodeFlow) return;
        if (completionTimer) {
          clearTimeout(completionTimer);
          completionTimer = null;
        }
        clearTimers();
        if (this.loginChildren.get(key) === child) this.loginChildren.delete(key);
        this.providerProbeCache = null;
        if (exitCode === 0 && !isAcpOAuth) {
          attempt.status = "done";
          attempt.message = undefined;
          notifyWaiters();
          void this.onLoginCompleted(providerId, accountId);
          if (!settled) {
            settled = true;
            resolvePromise({
              status: "done",
              url: attempt.url ?? null,
              code: attempt.code ?? null,
              needsCodeInput: attempt.needsCodeInput ?? false,
              canSwitchToCodeFlow: false,
              loginId: attempt.loginId,
              terminalCommand,
            });
          }
          return;
        }
        if (attempt.status === "waiting" || attempt.status === "preparing") {
          attempt.status = "error";
          const detail = extractLoginFailureMessage(accumulated);
          const formattedDetail =
            detail && providerId === "gemini"
              ? formatGoogleAuthError(detail, Boolean(account?.binaryPath))
              : detail;
          attempt.message = formattedDetail
            ? `${formattedDetail} Choose Try again to retry sign-in.`
            : `${descriptor.displayName} sign-in closed before completing. Choose Try again.`;
        }
        notifyWaiters();
        if (!settled) {
          settled = true;
          resolvePromise({
            status: isAcpOAuth || providerId === "gemini" ? "error" : "interactive",
            url: attempt.url ?? null,
            code: attempt.code ?? null,
            needsCodeInput: attempt.needsCodeInput ?? false,
            canSwitchToCodeFlow: false,
            loginId: attempt.loginId,
            terminalCommand,
            message: attempt.message,
          });
        }
      });
      child.on("error", () => {
        if (acpCompleted || retryingCodeFlow) return;
        if (completionTimer) {
          clearTimeout(completionTimer);
          completionTimer = null;
        }
        clearTimers();
        if (this.loginChildren.get(key) === child) this.loginChildren.delete(key);
        attempt.status = "error";
        attempt.message = `Could not launch ${descriptor.displayName} sign-in.`;
        notifyWaiters();
        if (!settled) {
          settled = true;
          reject(new HttpError(503, attempt.message));
        }
      });

      if (isAcpOAuth && child.stdin && !child.stdin.destroyed) {
        const initReq = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientInfo: { name: "ancilla", title: "Ancilla", version: ANCILLA_VERSION },
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
          },
        });
        child.stdin.write(`${initReq}\n`, "utf8");
      }
    });
  }

  private async generateApiThreadTitle(
    session: SessionRecord,
    firstText: string,
    modelOverride: string | null,
  ): Promise<string | null> {
    const account = session.accountId ? this.store.getProviderAccount(session.accountId) : null;
    if (account?.providerId !== "api") return null;
    const apiKey = this.resolveAccountApiKey(account);
    const baseUrl = account.apiBaseUrl ?? "https://api.openai.com/v1";
    const local = this.isLocalApiAccount(account);
    if (!apiKey && !local) return null;
    const kind = account.apiKind ?? "openai";
    const resident = local ? this.resolveActiveResidentLocalModel() : null;
    const safeOverride = this.sanitizeModelForProvider(modelOverride, "api");
    const model =
      (local && resident?.modelId) ||
      safeOverride ||
      this.sanitizeModelForProvider(session.modelId, "api") ||
      this.sanitizeModelForProvider(account.defaultModelId, "api") ||
      (kind === "openai" ? "gpt-5.3-codex" : null);
    if (!model) return null;
    // Skip LLM auto-titling for non-conversational specialist models (e.g. CellGemma gene-expression models).
    if (
      extractKnownModelMeta(model)?.isConversational === false ||
      this.localRuntime?.resolveCatalogModel(model)?.isConversational === false
    ) {
      return null;
    }
    const effectiveBase = local && resident?.baseUrl ? resident.baseUrl : baseUrl;
    const effectiveKey = local && resident ? resident.apiKey : apiKey;
    const brain =
      kind === "anthropic"
        ? new AnthropicProvider({ baseUrl: effectiveBase, model, apiKey: effectiveKey, local, enableThinking: false, defaultMaxTokens: 128 })
        : kind === "google"
          ? new GoogleGenAiProvider({ baseUrl: effectiveBase, model, apiKey: effectiveKey, local, enableThinking: false })
          : new OpenAiCompatibleProvider({ baseUrl: effectiveBase, model, apiKey: effectiveKey, local, enableThinking: false });
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 12_000);
    timeout.unref?.();
    let out = "";
    try {
      for await (const delta of brain.stream({
        messages: [
          { role: "system", content: "Reply with a short, specific 3 to 6 word title for the user's request, with no quotes or punctuation." },
          { role: "user", content: buildThreadTitlePrompt(firstText) },
        ],
        tools: [],
        enableThinking: false,
        maxTokens: 128,
        signal: abort.signal,
      })) {
        if (delta.type === "text") out += delta.delta;
      }
      return out.trim() || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async probeCodexQuotaOnce(accountId: string | null, forceRefresh = false): Promise<SubscriptionUsage | null> {
    if (this.closed) return null;
    const cacheKey = accountId ?? "default";
    const now = Date.now();
    const cached = this.codexQuotaProbeCache.get(cacheKey);
    if (!forceRefresh && cached && now - cached.at < 30_000) {
      return cached.usage;
    }
    const existing = this.codexQuotaProbeInFlight.get(cacheKey);
    if (existing) return existing;

    const run = (async (): Promise<SubscriptionUsage | null> => {
      if (this.readCodexQuotaFn) {
        const usage = await this.readCodexQuotaFn(accountId).catch(() => null);
        this.codexQuotaProbeCache.set(cacheKey, { at: Date.now(), usage });
        return usage;
      }
      if (this.hasCustomHostFactory || this.providerHostFactory || this.hasCustomExec) {
        return null;
      }
      const account = accountId ? this.store.getProviderAccount(accountId) : null;
      const probes = await this.probeProvidersCached(false).catch(() => ({} as Record<string, ProviderBinaryProbe>));
      const probe = probes["codex"];
      if (!probe?.available && !account?.binaryPath) {
        this.codexQuotaProbeCache.set(cacheKey, { at: Date.now(), usage: null });
        return null;
      }
      const runtime =
        (account?.runtimeOverride as MuseRuntime | null) ??
        (probe && probe.runtime !== "builtin"
          ? probe.runtime
          : this.options.platform === "win32"
            ? "native"
            : "posix");
      const plan = planProviderServe({
        providerId: "codex",
        platform: this.options.platform,
        runtime,
        distro: probe?.distro ?? this.wslDistro(),
        binaryPath: account?.binaryPath ?? probe?.binaryPath ?? null,
        customArgs: account && account.customArgs.length > 0 ? account.customArgs : null,
        cwd: this.options.dataDir,
      });
      const env = this.profilesFor().buildCliEnv({
        providerId: "codex",
        accountId,
        account,
        viaWsl: plan.viaWsl,
      });
      const cleanEnv = Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );
      const peer = new StdioJsonRpcPeer(
        {
          command: plan.command,
          args: plan.args,
          cwd: this.options.dataDir,
          env: cleanEnv,
        },
        { startTimeoutMs: 3_500 },
      );
      try {
        peer.spawn();
        await peer.request(
          "initialize",
          {
            clientInfo: { name: "ancilla", title: "Ancilla", version: ANCILLA_VERSION },
            capabilities: { experimentalApi: true },
          },
          3_000,
        );
        peer.notify("initialized", {});
        const raw = await peer.request("account/rateLimits/read", {}, 3_000);
        const parsed = parseCodexRateLimits(raw);
        this.codexQuotaProbeCache.set(cacheKey, { at: Date.now(), usage: parsed });
        return parsed;
      } catch {
        this.codexQuotaProbeCache.set(cacheKey, { at: Date.now(), usage: null });
        return null;
      } finally {
        await peer.close().catch(() => undefined);
      }
    })().finally(() => {
      this.codexQuotaProbeInFlight.delete(cacheKey);
    });

    this.codexQuotaProbeInFlight.set(cacheKey, run);
    return run;
  }

  private providerQuotasView(): Record<string, unknown>[] {
    // Hydrate any persisted non-Muse provider quota snapshots from SQLite (survives server restarts).
    for (const saved of this.store.listSubscriptionUsage("provider-quota:")) {
      const rest = saved.scope.slice("provider-quota:".length);
      const sepIdx = rest.indexOf(":");
      if (sepIdx <= 0) continue;
      const providerId = this.normalizeProviderId(rest.slice(0, sepIdx));
      if (providerId === "muse") continue;
      const accRaw = rest.slice(sepIdx + 1) || "default";
      const pKey = `${providerId}::${accRaw}`;
      const existing = this.providerUsageByKey.get(pKey);
      if (!existing || saved.usage.observedAtMs > existing.observedAtMs) {
        this.providerUsageByKey.set(pKey, saved.usage);
      }
    }

    const out: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const accountsById = new Map<string, ProviderAccountRecord>();
    for (const acc of this.store.listProviderAccounts()) {
      accountsById.set(acc.id, acc);
    }

    const addEntry = (
      providerId: ProviderId,
      accountId: string | null,
      accountName: string | null,
      account?: ProviderAccountRecord | null,
    ) => {
      if (providerId === "muse") return;
      const pKey = `${providerId}::${accountId ?? "default"}`;
      if (seen.has(pKey)) return;
      seen.add(pKey);
      const descriptor = descriptorForProvider(providerId);
      const scope = `provider-quota:${providerId}:${accountId ?? "default"}`;
      const usage = this.providerUsageByKey.get(pKey) ?? this.store.getSubscriptionUsage(scope);
      if (usage && !this.providerUsageByKey.has(pKey)) {
        this.providerUsageByKey.set(pKey, usage);
      }
      const resolvedAccount = account ?? (accountId ? accountsById.get(accountId) ?? null : null);
      const local =
        providerId === "api" &&
        (this.isLocalApiAccount(resolvedAccount) || accountId === "api-mesh-local");
      out.push({
        providerId,
        displayName: descriptor.displayName,
        accountId,
        accountName: accountName ?? resolvedAccount?.name ?? null,
        quotaSupport: mapQuotaSupportForUi(descriptor.capabilities.quotaSupport),
        usageDashboardUrl: descriptor.usageDashboardUrl,
        ...(local ? { local: true } : {}),
        usage: usage ?? null,
      });
    };

    for (const host of this.hosts.values()) {
      if (host.providerId !== "muse") {
        const acc = host.accountId ? accountsById.get(host.accountId) ?? null : null;
        addEntry(host.providerId, host.accountId, acc?.name ?? null, acc);
      }
    }
    for (const acc of accountsById.values()) {
      addEntry(acc.providerId, acc.id, acc.name, acc);
    }
    for (const [pKey] of this.providerUsageByKey) {
      const idx = pKey.indexOf("::");
      if (idx > 0) {
        const providerId = this.normalizeProviderId(pKey.slice(0, idx));
        const rawAcc = pKey.slice(idx + 2);
        const accountId = rawAcc === "default" ? null : rawAcc;
        const acc = accountId ? accountsById.get(accountId) ?? null : null;
        addEntry(providerId, accountId, acc?.name ?? null, acc);
      }
    }
    for (const used of this.store.listUsedProviderAccounts()) {
      if (used.providerId === "api" && !used.accountId) continue;
      const acc = used.accountId ? accountsById.get(used.accountId) ?? null : null;
      addEntry(used.providerId, used.accountId, acc?.name ?? null, acc);
    }
    return out;
  }
}

function mapQuotaSupportForUi(
  raw: ProviderCapabilities["quotaSupport"],
): "windows" | "tier-only" | "ledger-only" | "none" {
  switch (raw) {
    case "cli-direct":
    case "runtime-push":
      return "windows";
    case "tier-only":
      return "tier-only";
    case "api-ledger":
      return "ledger-only";
    case "none":
    default:
      return "none";
  }
}

function titleFromEvents(eventList: { method: string; params: Record<string, unknown> }[]): string | null {
  for (const ev of eventList) {
    const itemRec = asRecord(ev.params["item"]);
    if (itemRec && itemRec["kind"] === "userMessage") {
      const promptText = str(itemRec["displayText"]) ?? str(itemRec["text"]) ?? "";
      const derived = deriveTitle(promptText);
      if (derived) {
        return derived;
      }
    }
  }
  const noFirstPromptFound = null;
  return noFirstPromptFound;
}

/** Extracts the prompt text of the first user message event for thread titling. */
function firstUserText(eventList: { method: string; params: Record<string, unknown> }[]): string | null {
  for (const ev of eventList) {
    const itemRec = asRecord(ev.params["item"]);
    if (itemRec && itemRec["kind"] === "userMessage") {
      const userMsg = str(itemRec["displayText"]) ?? str(itemRec["text"]) ?? "";
      if (userMsg.trim().length > 0) {
        return userMsg;
      }
    }
  }
  const noFirstUserTextFound = null;
  return noFirstUserTextFound;
}

export async function resolveMusePath(
  currentPlatform: string,
  targetDistro: string,
): Promise<string | null> {
  if (currentPlatform === "win32") {
    const envProbe = await probeEnvironment(defaultExec, currentPlatform);
    void targetDistro;
    return envProbe.musePath;
  }
  const result = await defaultExec("sh", ["-lc", "command -v muse"]);
  if (result.exitCode !== 0) {
    const noMusePathFound = null;
    return noMusePathFound;
  }
  const lines = result.stdout.split("\n").map((line) => line.trim());
  return lines.find((line) => line.length > 0) ?? null;
}

export { resolveMuseInDistro };
