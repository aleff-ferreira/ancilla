import { controlTool, directLiveAction } from "./live-controls.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseUserAuthorizationIntent, type AuthorizationHub, type PendingAuthorizationView } from "../assistant/launcher.js";
import type { AssistantService } from "../assistant/service.js";
import { NotFoundError, ValidationError } from "../assistant/store.js";
import { makeBrain, makeBrowseBrain, type BrainContext, type BrainFactoryDeps, type ChosenBrain, type MuseExecRunner, type ResolvedApiAccount } from "./brains.js";
import { MACHINE_TOOL_NAMES } from "../machine/tools.js";
import type { BrainProvider, BrainRequest, ChatImage, ChatMessage, ToolCall } from "./brain.js";
import type { MuseBrainHost, MuseThreadBrain } from "./muse-brain.js";
import { AssistantVoiceHost, TaskHub } from "./assistant-host.js";
import type { UiContextUpdate } from "./host.js";
import { ComputerTools, type ComputerToolsDeps } from "./computer-tools.js";
import type { VoiceConnectors } from "./tools.js";
import type { HarnessReader } from "./harness.js";
import type { WorkspaceVoiceDeps } from "./workspace-tools.js";
import { ConversationStore } from "./conversations.js";
import type { Voice } from "./engines.js";
import { FlightLog } from "./flight.js";
import { createRemoteEngines, createSherpaEngines, httpSpeechVoices, inspectPack, type PackReport, type SherpaEngineOptions, type SherpaEngineSet, type VoiceEngineSet, type VoicePackLayout } from "./engines/index.js";
import { InstallError, PackInstaller, type InstallerDeps, type PackJob } from "./installer.js";
import { supertonicVoices } from "./engines/tts.js";
import { summarize, type Summary } from "./metrics.js";
import { buildSystemPrompt } from "./prompt.js";
import type { ClientMessage, ServerMessage, TurnMetrics } from "./protocol.js";
import { serialize } from "./protocol.js";
import { systemScheduler, type Scheduler } from "./scheduler.js";
import { VoiceSession } from "./session.js";
import { isTalkerBrain, primeBrain, standalonePrefix, standaloneQuestion, TalkerTurn } from "./talker.js";
import { guessLanguage, hasCodeSwitch } from "./text.js";
import { selectToolsForTurn } from "./tool-router.js";
import { S2sVoiceTransport, type S2sTransportOptions } from "./s2s-transport.js";
import { VoiceSettingsStore, type BrainSetting, type VoiceSettings, type VoiceSettingsView } from "./settings.js";

function cliScopeOf(brain: BrainSetting): { providerId: string; accountId: string | null; model: string | null } | null {
  if (brain.kind === "muse") {
    return { providerId: "muse", accountId: brain.accountId ?? null, model: brain.model ?? null };
  }
  if (brain.kind === "provider" && brain.providerId !== "api") {
    return { providerId: brain.providerId, accountId: brain.accountId ?? null, model: brain.model ?? null };
  }
  return null;
}

/**
 * The voice as the server runs it: the models, which stay loaded between calls and are let go when nobody has called for
 * a while; the one call that may be open; the conversation it goes on from; the settings. The server hands it a socket
 * and the first message, and everything else, from the notes to the tasks, is wired here.
 */

export interface CallSocket {
  sendText(text: string): void;
  sendBinary(data: Buffer): void;
  close(code: number, reason: string): void;
}

export type HelloMessage = Extract<ClientMessage, { type: "hello" }>;

/** A call that is open, as the socket sees it. */
export interface CallHandle {
  onAudio(pcm: Int16Array): void;
  onMessage(message: ClientMessage): void;
  /** The socket is gone or the person hung up. */
  close(reason: string): Promise<void>;
  readonly id: string;
}

export class VoiceUnavailableError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = "VoiceUnavailableError";
  }
}

export interface VoiceServiceDeps {
  workers?: () => readonly import("./worker-routing.js").VoiceWorker[];
  /** Optional OS keychain master key for encrypting `voice-secrets.json` at rest (`aes-256-gcm`). */
  masterKey?: Buffer | Uint8Array | null;
  /** The data folder, or ":memory:". */
  dataDir: string;
  assistant: (create: boolean) => AssistantService | null;
  log: (line: string) => void;
  /** What a Muse thread needs of the server, when this server has a Muse host to think in. */
  museHost?: MuseBrainHost | null;
  /** For tests: a model that stands in for Muse. */
  museBrain?: (context: BrainContext) => BrainProvider;
  /** The read-only view of the harness the call may look at. */
  harness?: HarnessReader | null;
  /** One `muse exec` through the server's routing, for the model that browses when it is Muse. */
  museExec?: MuseExecRunner | null;
  /** Resolves a saved `Settings -> Providers` API account for direct HTTP voice/browse brains. */
  resolveApiAccount?: (accountId: string | null) => ResolvedApiAccount | null;
  /** Display name for a provider and optional account. */
  providerName?: (providerId: string, accountId: string | null) => string;
  /** Default provider/account configured on a project folder when the assistant is set to Follow project. */
  projectDefault?: (cwd: string | null) => { providerId: string; accountId: string | null; modelId: string | null } | null;
  /** Whether Meta Muse CLI is confirmed available (`true`), confirmed absent (`false`), or not yet probed (`null`). */
  museAvailable?: () => boolean | null;
  /** Ensures auto-resolved default thread provider is computed before opening calls or handling connected turns. */
  ensureProviderReady?: () => Promise<void>;
  /** Cached Muse model IDs (`<museHome>/model-catalog/*.json` plus optional static Muse 1.4.15+ IDs unless `diskOnly` is set). */
  museCatalogModels?: (accountId?: string | null, options?: { diskOnly?: boolean }) => readonly string[];
  /** Local runtime aliases and active thread model IDs for ASR/phonetic grounding. */
  localModels?: () => readonly string[];
  /** Notifies the host server when a voice client reports focused thread/project changes. */
  onUiContextChange?: (update: UiContextUpdate) => void;
  /** The assistant's own browser, which the `browse` tool starts web tasks on; without it the tool is not offered. */
  browse?: { available(): Promise<{ ok: boolean; reason?: string }> } | null;
  /** The connected accounts, which the `use_connector` tool starts tasks on; without any the tool is not offered. */
  connectors?: VoiceConnectors | null;
  /** Workspace inspection, authorized process/URL launching, and live page/animation diagnostics. */
  workspace?: WorkspaceVoiceDeps | null;
  /** Full Ancilla app control, interactive terminal sessions, filesystem ops, and host computer automation. */
  computer?: ComputerToolsDeps | null;
  /** Shared user authorization hub for inline call-card prompts. */
  authorizations?: AuthorizationHub | null;
  scheduler?: Scheduler;
  /** For tests: the engines, instead of the downloaded ones. */
  engineFactory?: (layout: VoicePackLayout, options: SherpaEngineOptions) => SherpaEngineSet;
  /** For tests: custom HTTP fetch for speech servers. */
  fetchImpl?: typeof fetch;
  /** How long the models stay loaded after the last call. */
  idleUnloadMs?: number;
  /** For tests: what the installer is given instead of its defaults. */
  installer?: Partial<InstallerDeps>;
  /** Emits an event whenever an utterance is recorded into `utterances` + `utterance_sync`. */
  onUtteranceRecorded?: (ev: {
    conversationId: string;
    turn: number;
    role: "user" | "assistant";
    serverSeq: number;
    source?: "voice" | "text" | "event";
  }) => void;
}

export interface VoiceAttachAuthContext {
  authenticatedDeviceId?: string | null;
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
}

export interface VoiceStatus {
  /** Everything a call cannot go without is installed. */
  available: boolean;
  pack: PackReport;
  layout: VoicePackLayout;
  engines: { loaded: boolean; asr: string | null; tts: string | null; sampleRate: number | null; loadMs: number | null };
  call: { active: boolean; id: string | null; conversation: string | null; since: number | null };
  settings: VoiceSettingsView;
  brain: { label: string; local: boolean; problem: string | null };
  voices: Voice[];
  latency: { turns: number; firstAudio: Summary; endpoint: Summary };
}

interface ActiveCall {
  id: string;
  conversation: string;
  deviceId: string | null;
  since: number;
  session: VoiceSession;
  socket: CallSocket;
  ended: boolean;
  getThread: () => MuseThreadBrain | undefined;
  getBrainLabel: () => string;
}

const DEFAULT_IDLE_UNLOAD_MS = 10 * 60_000;
/** A conversation not touched for this long is not picked up again by a new call: it starts a new one (the notes carry on). */
const RESUME_WITHIN_MS = 8 * 3_600_000;
const KEEP_METRICS = 60;

export class VoiceService {
  readonly settings: VoiceSettingsStore;
  readonly hub = new TaskHub();
  private engines: VoiceEngineSet | null = null;
  private loading: Promise<VoiceEngineSet> | null = null;
  private stale = false;
  private brainPrime: { key: string; controller: AbortController; at: number; running: boolean } | null = null;

  private warmConversation(settings: VoiceSettings): void {
    if (settings.brain.kind !== "openai" || !settings.brain.local || this.closed || this.calls.size) return;
    const profile = this.deps.assistant(false)?.store.getProfile();
    if (!profile) return;
    const persona = { name: profile.name, language: profile.communication.language.trim(), tone: null };
    const key = JSON.stringify([settings.brain, persona]);
    const now = this.scheduler.now();
    if (this.brainPrime?.key === key && now - this.brainPrime.at < 120_000) return;
    this.brainPrime?.controller.abort();
    const { brain } = makeBrain(settings, { project: settings.defaultProject, name: persona.name, museSession: null, rememberMuseSession: () => {} }, this.brainDeps());
    const entry = { key, controller: new AbortController(), at: now, running: true };
    this.brainPrime = entry;
    void primeBrain(brain, () => standalonePrefix(persona), AbortSignal.any([entry.controller.signal, AbortSignal.timeout(30000)])).finally(() => { entry.running = false; });
  }

  private prioritizeTurn(): void {
    if (this.brainPrime?.running) this.brainPrime.controller.abort();
  }

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly calls = new Map<string, ActiveCall>();
  private attachLock: Promise<void> = Promise.resolve();
  private readonly inFlightConnectedTurns = new Map<string, Promise<ConnectedTurnResult>>();
  private closed = false;
  private readonly recent: TurnMetrics[] = [];
  private readonly callConversations = new Map<string, string>();
  private readonly scheduler: Scheduler;
  readonly installer: PackInstaller;

  private get active(): ActiveCall | null {
    let latest: ActiveCall | null = null;
    for (const c of this.calls.values()) {
      if (!c.ended) latest = c;
    }
    return latest;
  }

  constructor(private readonly deps: VoiceServiceDeps) {
    this.settings = new VoiceSettingsStore(deps.dataDir === ":memory:" ? null : deps.dataDir, (line) => deps.log(line), deps.masterKey);
    this.scheduler = deps.scheduler ?? systemScheduler;
    this.installer = new PackInstaller({ dir: this.voiceDir(), log: (line) => deps.log(line), ...(deps.installer ?? {}) });
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Installing the voice

  /** Starts downloading the voice. Refused where there is no data folder to put it in, or a call is open. */
  startInstall(options: { refine: boolean }): PackJob {
    if (this.deps.dataDir === ":memory:" && !this.deps.installer?.dir) throw new VoiceUnavailableError("There is no data folder here, so the voice cannot be installed.");
    try {
      this.installer.start(options);
    } catch (error) {
      if (error instanceof InstallError) throw new VoiceUnavailableError(error.message);
      throw error;
    }
    // When it is done the models that were loaded (if any) are stale: the next call loads what was just installed.
    void this.installer.settled().then((job) => {
      if (job.state === "done") {
        this.stale = true;
        if (this.active === null) void this.unload();
      }
    });
    return this.installer.job();
  }

  async removePack(): Promise<void> {
    if (this.active) throw new VoiceUnavailableError("End the call first.");
    await this.unload();
    try {
      await this.installer.remove();
    } catch (error) {
      if (error instanceof InstallError) throw new VoiceUnavailableError(error.message);
      throw error;
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // What is installed

  private voiceDir(): string {
    return join(this.deps.dataDir === ":memory:" ? "." : this.deps.dataDir, "voice");
  }

  private flight: FlightLog | null | undefined;

  /** The flight recorder's files, one per conversation, next to the voice's models; none where there is no data folder. */
  flightLog(): FlightLog | null {
    if (this.flight === undefined) this.flight = this.deps.dataDir === ":memory:" ? null : new FlightLog(join(this.voiceDir(), "flight"), (line) => this.deps.log(`voice: ${line}`));
    return this.flight;
  }

  layout(): VoicePackLayout {
    const s = this.settings.get();
    const bundled = join(this.voiceDir(), "runtime");
    const runtimeDir = s.runtimeDir ?? (existsSync(join(bundled, "node_modules", "sherpa-onnx-node", "package.json")) ? bundled : null);
    return { runtimeDir, modelsDir: s.modelsDir ?? join(this.voiceDir(), "models") };
  }

  /**
   * Resolves the active voice settings against the Assistant profile's unified model preference whenever the voice brain is
   * set to follow the assistant (`kind === "assistant"`), left at its untouched default (`{ kind: "muse", model: null }`),
   * or pinned to a stale Muse model on disk that is absent from the cached catalog or predates the Assistant profile.
   */
  effectiveSettings(projectHint?: string | null): VoiceSettings {
    let raw = this.settings.get();
    const profile = this.deps.assistant(false)?.store.getProfile() ?? null;
    if (raw.brain.kind === "muse" && raw.brain.model !== null) {
      const catalog = this.deps.museCatalogModels?.(raw.brain.accountId ?? null, { diskOnly: true }) ?? [];
      const age = this.settings.diskSnapshotAge();
      const invalidInCatalog = !age.updatedAtRuntime && catalog.length > 0 && !catalog.includes(raw.brain.model);
      const staleDiskFile =
        !raw.brain.accountId && !age.updatedAtRuntime &&
        age.loadedFromDiskAt !== null &&
        profile !== null &&
        profile.model.providerId !== null &&
        age.loadedFromDiskAt + 50 < profile.updatedAt;
      const museAbsentOnDisk =
        !raw.brain.accountId &&
        !age.updatedAtRuntime &&
        age.loadedFromDiskAt !== null &&
        this.deps.museAvailable?.() === false;
      if (invalidInCatalog || staleDiskFile) {
        raw = { ...raw, brain: { kind: "assistant" } };
      } else if (museAbsentOnDisk) {
        const candidate = this.resolveAssistantBrain(raw, profile, projectHint);
        if (candidate && candidate.kind !== "muse") {
          raw = { ...raw, brain: { kind: "assistant" } };
        }
      }
    }
    if (
      raw.brain.kind === "assistant" ||
      (raw.brain.kind === "muse" && raw.brain.model === null && !raw.brain.accountId)
    ) {
      const resolved = this.resolveAssistantBrain(raw, profile, projectHint);
      if (resolved) return { ...raw, brain: resolved };
      if (raw.brain.kind === "assistant") {
        return { ...raw, brain: { kind: "muse", model: null } };
      }
    }
    return raw;
  }

  /** The model the person chose for the Assistant (or, failing that, its project's), as a brain setting; null when none was chosen. */
  private resolveAssistantBrain(raw: VoiceSettings, profile: ReturnType<AssistantService["store"]["getProfile"]> | null, projectHint?: string | null): BrainSetting | null {
    const pref = profile?.model ?? null;
    const targetProject = projectHint === undefined ? raw.defaultProject : projectHint;
    const resolved = pref && pref.providerId !== null ? pref : (this.deps.projectDefault?.(targetProject) ?? null);
    if (!resolved || resolved.providerId === null) return null;
    if (resolved.providerId === "muse") {
      return resolved.accountId ? { kind: "muse", model: resolved.modelId, accountId: resolved.accountId } : { kind: "muse", model: resolved.modelId };
    }
    return { kind: "provider", providerId: resolved.providerId, accountId: resolved.accountId, model: resolved.modelId };
  }

  /**
   * What `kind: "assistant"` resolves to, whatever the voice itself is set to: the model that does the work (browsing, a
   * connected account, a task's steps when Muse is out of reach). The voice may be a small model on this computer that only
   * talks; it never reads a web page, and a stranger's page never reaches it.
   */
  assistantBrain(projectHint?: string | null): BrainSetting {
    const profile = this.deps.assistant(false)?.store.getProfile() ?? null;
    return this.resolveAssistantBrain(this.settings.get(), profile, projectHint) ?? { kind: "muse", model: null };
  }

  status(): VoiceStatus {
    const layout = this.layout();
    const pack = inspectPack(layout);
    const settings = this.settings.view();
    const project = settings.defaultProject;
    const effective = this.effectiveSettings(project);
    const chosen = makeBrain(
      effective,
      {
        project,
        name: "Assistant",
        museSession: null,
        rememberMuseSession: () => undefined,
      },
      this.brainDeps(),
    );
    const asr = this.engines?.engines.asr;
    const tts = this.engines?.engines.tts;
    const remoteReady = settings.speech.kind === "http" && (settings.speech.local || settings.hasSpeechKey);
    return {
      available: settings.speech.kind === "http" ? remoteReady : pack.ready,
      pack,
      layout,
      engines: { loaded: this.engines !== null, asr: asr?.id ?? null, tts: tts?.id ?? null, sampleRate: tts?.sampleRate ?? null, loadMs: null },
      call: { active: this.active !== null, id: this.active?.id ?? null, conversation: this.active?.conversation ?? null, since: this.active?.since ?? null },
      settings,
      brain: { label: chosen.brain.label, local: chosen.brain.capabilities.local, problem: chosen.problem },
      voices: settings.speech.kind === "http" ? httpSpeechVoices() : pack.tts ? supertonicVoices() : [],
      latency: {
        turns: this.recent.length,
        firstAudio: summarize(this.recent.map((m) => m.firstAudioMs).filter((x): x is number => x !== null)),
        endpoint: summarize(this.recent.map((m) => m.endpointMs).filter((x): x is number => x !== null)),
      },
    };
  }

  private brainDeps(): BrainFactoryDeps {
    return {
      museHost: this.deps.museHost ?? null,
      muse: this.deps.museBrain ?? null,
      keyFor: (b) => this.settings.keyFor(b),
      resolveApiAccount: this.deps.resolveApiAccount,
      providerName: this.deps.providerName,
    };
  }

  /** The model that browses for the assistant: the Assistant's own, never the voice's (which may be a small model that only talks), used with the browser's tools only (see browser/agent.ts). */
  browseBrain(): ChosenBrain {
    return makeBrowseBrain({ ...this.settings.get(), brain: this.assistantBrain() }, {
      keyFor: (b) => this.settings.keyFor(b),
      museExec: this.deps.museExec ?? null,
      resolveApiAccount: this.deps.resolveApiAccount,
      providerName: this.deps.providerName,
      log: this.deps.log,
    });
  }

  /** What the model of a call is told about it. Used by the settings page's test as well. */
  brainFor(project: string | null) {
    return makeBrain(this.effectiveSettings(project), { project, name: "Assistant", museSession: null, rememberMuseSession: () => undefined }, this.brainDeps());
  }

  /** Applies a change from the page. Engines that were built with the old settings are rebuilt for the next call. */
  updateSettings(patch: unknown): VoiceSettingsView {
    const before = this.settings.get();
    const view = this.settings.update(patch);
    const after = this.settings.get();
    if (
      before.refine !== after.refine ||
      before.ttsSteps !== after.ttsSteps ||
      before.runtimeDir !== after.runtimeDir ||
      before.modelsDir !== after.modelsDir ||
      JSON.stringify(before.speech) !== JSON.stringify(after.speech)
    ) {
      this.stale = true;
      if (this.active === null) void this.unload();
    }
    return view;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The models

  private async build(): Promise<VoiceEngineSet> {
    const s = this.settings.get();
    if (s.speech.kind === "http") {
      const set = createRemoteEngines({
        baseUrl: s.speech.baseUrl,
        sttModel: s.speech.sttModel,
        ttsModel: s.speech.ttsModel,
        apiKey: () => this.settings.speechKeyFor(),
        fetchImpl: this.deps.fetchImpl,
        log: (line) => this.deps.log(`voice: ${line}`),
      });
      await Promise.all([set.engines.asr.warm?.(), set.engines.tts.warm?.()]);
      return set;
    }
    const options: SherpaEngineOptions = { refine: s.refine, ttsSteps: s.ttsSteps, log: (line) => this.deps.log(`voice: ${line}`) };
    const layout = this.layout();
    const set = (this.deps.engineFactory ?? createSherpaEngines)(layout, options);
    await Promise.all([set.engines.asr.warm?.(), set.engines.tts.warm?.()]);
    return set;
  }

  /** The loaded engines, loading them first if need be. A pack that is not all there is a plain explanation, not a crash. */
  async ensureEngines(): Promise<VoiceEngineSet> {
    if (this.closed) throw new VoiceUnavailableError("Ancilla is shutting down.", 503);
    this.cancelIdle();
    if (this.engines && !this.stale) return this.engines;
    if (this.engines && this.stale && this.active === null) await this.unload();
    if (!this.engines && !this.loading) {
      const s = this.settings.get();
      if (s.speech.kind === "http") {
        if (!s.speech.local && this.settings.speechKeyFor() === null) {
          throw new VoiceUnavailableError("The speech server needs an API key. Add one in Settings, Voice.");
        }
      } else {
        // An injected factory (a test) brings its own engines; the downloaded ones must all be there.
        const report = this.deps.engineFactory ? null : inspectPack(this.layout());
        if (report && !report.ready) throw new VoiceUnavailableError(`The voice is not installed yet: ${report.missing.join(", ")} missing. Install it in Settings, Voice.`);
      }
      this.loading = this.build()
        .then((set) => {
          this.engines = set;
          this.stale = false;
          return set;
        })
        .finally(() => {
          this.loading = null;
        });
    }
    return (this.engines ?? this.loading) as Promise<VoiceEngineSet>;
  }

  /** Alias for `prewarm()` invoked opportunistically on WebSocket connect and UI boot. */
  warm(): Promise<void> {
    return this.prewarm();
  }

  /** Syncs an external model switch on the underlying Muse session into any open voice call bound to that session. */
  onMuseSessionModelChanged(sessionId: string, modelId: string | null): void {
    for (const active of this.calls.values()) {
      if (active.ended) continue;
      const thread = active.getThread();
      if (!thread || thread.currentSessionId !== sessionId) continue;
      if (modelId !== null) thread.syncExternalModel(sessionId, modelId);
      else thread.switchModel(null);
      try {
        active.socket.sendText(serialize({ type: "model", label: active.getBrainLabel() }));
      } catch {
        /* socket may have closed */
      }
    }
  }

  /** Loads the models ahead of a call, so that the first words are not the slowest. Never throws. */
  async prewarm(): Promise<void> {
    try {
      this.warmConversation(this.effectiveSettings());
      await this.ensureEngines();
      // A call may never follow: the models are let go after the idle time, as they are after a call.
      if (this.active === null && !this.closed) this.scheduleUnload();
    } catch (error) {
      this.deps.log(`voice: warming the models failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private cancelIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleUnload(): void {
    this.cancelIdle();
    const wait = this.deps.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
    this.idleTimer = setTimeout(() => void this.unload(), wait);
    this.idleTimer.unref?.();
  }

  private async unload(): Promise<void> {
    this.cancelIdle();
    if (this.active !== null) return;
    const set = this.engines;
    this.engines = null;
    if (set) {
      try {
        await set.dispose();
      } catch (error) {
        this.deps.log(`voice: the models would not unload: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Conversations

  conversations(create = false): ConversationStore | null {
    const assistant = this.deps.assistant(create);
    return assistant ? new ConversationStore(assistant.store) : null;
  }

  /** Deletes one conversation, and the record of how its turns went. */
  removeConversation(id: string): boolean {
    const store = this.conversations(false);
    if (!store || !store.remove(id)) return false;
    this.flightLog()?.remove(id);
    return true;
  }

  /** Deletes every conversation, and every record of how their turns went. */
  removeAllConversations(): number {
    const store = this.conversations(false);
    const gone = store ? store.purge(null) : 0;
    this.flightLog()?.prune(null);
    return gone;
  }

  /** Deletes conversations older than the retention the person chose. Called when a call opens; cheap. */
  private expire(store: ConversationStore): void {
    const days = this.settings.get().keepDays;
    try {
      if (days !== null) {
        const gone = store.purge(Date.now() - days * 86_400_000);
        if (gone > 0) this.deps.log(`voice: ${gone} conversation${gone === 1 ? "" : "s"} older than ${days} days were deleted`);
      }
      // Whatever was kept for a conversation that is no longer there goes too, however it went.
      this.flightLog()?.prune(new Set(store.ids()));
    } catch (error) {
      this.deps.log(`voice: old conversations could not be deleted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // A call

  private async withAttachLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.attachLock;
    let release!: () => void;
    this.attachLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Opens a call on `socket`. `handoff: "transfer"` (default) ends existing calls; `"coexist"` keeps other devices' calls open. */
  async attach(socket: CallSocket, hello: HelloMessage, authContext?: VoiceAttachAuthContext): Promise<CallHandle> {
    return await this.withAttachLock(async () => {
      if (this.closed) throw new VoiceUnavailableError("Ancilla is shutting down.", 503);
      const assistant = this.deps.assistant(true);
      if (!assistant) throw new VoiceUnavailableError("The assistant's memory could not be opened, so the voice cannot start.", 503);
      const authedDeviceId = authContext?.authenticatedDeviceId?.trim() || null;
      const assertDeviceActive = (): void => {
        if (authedDeviceId && assistant.store.schema().version >= 10) {
          const devRow = assistant.store.get("SELECT revoked_at FROM paired_devices WHERE device_id = ?", [authedDeviceId]);
          if (!devRow || (devRow.revoked_at !== null && devRow.revoked_at !== undefined)) {
            throw new VoiceUnavailableError("This paired device has been revoked.", 401);
          }
        }
      };
      assertDeviceActive();
      const handoff = hello.handoff ?? "transfer";
      const deviceId = authedDeviceId ?? (hello.deviceId?.trim() || null);
      const closeConflictingCalls = async (): Promise<void> => {
        if (handoff === "transfer") {
          await Promise.all([...this.calls.values()].map((c) => this.endCall(c, "another window took the call over")));
        } else if (deviceId) {
          await Promise.all(
            [...this.calls.values()].filter((c) => c.deviceId === deviceId).map((c) => this.endCall(c, "device reconnected")),
          );
        }
      };
      await closeConflictingCalls();
      const set = await this.ensureEngines();
      if (this.closed) throw new VoiceUnavailableError("Ancilla is shutting down.", 503);
      assertDeviceActive();
      await closeConflictingCalls();
    const store = new ConversationStore(assistant.store);
    this.expire(store);
    const settings = this.settings.get();
    const requestedProject = hello.project === undefined ? settings.defaultProject : hello.project;
    const latest = store.latest();
    const resolvedResume =
      hello.resume && store.exists(hello.resume)
        ? hello.resume
        : hello.resume && this.callConversations.has(hello.resume)
          ? (this.callConversations.get(hello.resume) ?? null)
          : null;
    const conversation =
      hello.thread && store.exists(hello.thread)
        ? hello.thread
        : resolvedResume && store.exists(resolvedResume)
          ? resolvedResume
          : latest && latest.project === requestedProject && Date.now() - latest.updatedAt < RESUME_WITHIN_MS
            ? latest.id
            : store.create(requestedProject);
    const project = store.get(conversation)?.project ?? null;
    let callProject = project;
    let callSessionId: string | null = hello.activeSessionId ?? null;
    if (hello.activeSessionId !== undefined) {
      this.deps.onUiContextChange?.({ sessionId: callSessionId, project: callProject });
    }
    await this.deps.ensureProviderReady?.();
    let activeSettings = this.effectiveSettings(project);
    let activeSig = JSON.stringify(activeSettings.brain);
    let recentSwitchLabel: string | null = null;
    let lastEarlySettleSavedMs: number | null = null;
    const emitModelLabel = (label: string): void => {
      try {
        socket.sendText(serialize({ type: "model", label }));
      } catch {
        /* socket may have closed */
      }
    };
    const handleModelResolved = (resolvedModelId: string | null, label: string): void => {
      emitModelLabel(label);
      const raw = this.settings.get();
      if (
        resolvedModelId &&
        raw.brain.kind === "muse" &&
        raw.brain.model !== null &&
        raw.brain.model !== resolvedModelId
      ) {
        try {
          this.settings.update({
            brain: {
              ...raw.brain,
              model: resolvedModelId,
            },
          });
          activeSettings = this.effectiveSettings(project);
          activeSig = JSON.stringify(activeSettings.brain);
          this.deps.log(`voice: healed stale Muse model in voice.json from ${raw.brain.model} to ${resolvedModelId}`);
        } catch {
          /* best effort */
        }
      }
    };
    let activeChosen = makeBrain(
      activeSettings,
      {
        project,
        name: assistant.store.getProfile().name,
        museSession: store.museSession(conversation),
        rememberMuseSession: (sessionId) => store.setMuseSession(conversation, sessionId),
        onModelResolved: handleModelResolved,
        onEarlySettle: (savedMs) => {
          lastEarlySettleSavedMs = savedMs;
        },
        workingMemoryCompactor: (sid, earlier) =>
          assistant.workingMemory.compactChatHistory({
            sessionId: sid,
            project: project ?? "",
            providerId: activeSettings.brain.kind,
            reason: "muse_48k_rotation",
            droppedMessages: earlier,
          }),
      },
      this.brainDeps(),
    );
    void activeChosen.brain.warm?.();
    let hasCallFocus = hello.activeSessionId !== undefined;
    const callComputerTools = this.deps.computer
      ? new ComputerTools({
          ...this.deps.computer,
          focusedSessionId: () => (hasCallFocus ? callSessionId : undefined),
          projectCwd: () => callProject,
        })
      : null;
    const host = new AssistantVoiceHost({
      liveControls: {
        spec: controlTool(hello.appControls === true, Boolean(callComputerTools)),
        run: async (call, context) => {
          if (callComputerTools) {
            try {
              const parsed = JSON.parse(call.arguments || "{}") as unknown;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const ext = await callComputerTools.runControlAppExtension(parsed as Record<string, unknown>, context);
                if (ext !== null) return ext;
              }
            } catch {
              /* fall through to live call controls */
            }
          }
          return session.controlFromModel(call, context);
        },
      },
      assistant,
      conversations: store,
      conversationId: conversation,
      settings: () => this.effectiveSettings(callProject),
      hub: this.hub,
      project: () => callProject,
      ...(hello.activeSessionId !== undefined ? { activeSessionId: () => callSessionId } : {}),
      onUiContextChange: (update) => {
        hasCallFocus = true;
        callSessionId = update.sessionId;
        if (update.project !== undefined) callProject = update.project;
        this.deps.onUiContextChange?.(update);
      },
      harness: this.deps.harness ?? null,
      ...(this.deps.browse ? { browse: this.deps.browse } : {}),
      ...(this.deps.connectors ? { connectors: this.deps.connectors } : {}),
      ...(this.deps.workspace ? { workspace: this.deps.workspace } : {}),
      ...(this.deps.computer ? { computer: this.deps.computer } : {}),
      ...(this.deps.authorizations ? { authorizations: this.deps.authorizations } : {}),
      liveState: () => ({ activeModel: activeChosen.brain.label, recentSwitch: recentSwitchLabel }),
      ...(this.deps.workers ? { workers: this.deps.workers } : {}),
      knownModels: () => [
        ...(this.deps.museCatalogModels?.() ?? []),
        ...(this.deps.localModels?.() ?? []),
        ...(this.deps.workers?.().map((w) => w.label) ?? []),
      ],
      ...(this.deps.onUtteranceRecorded ? { onUtteranceRecorded: this.deps.onUtteranceRecorded } : {}),
      log: (line) => this.deps.log(line),
    });
    // A model that keeps what it has read of a prompt reads the start of this call's prompt (the system text and the tools) now, while the person settles in.
    this.warmConversation(activeSettings);
    let pendingHttpSwitchLabel: string | null = null;
    const self = this;
    const liveBrain: BrainProvider = {
      get id() {
        return activeChosen.brain.id;
      },
      get label() {
        return activeChosen.brain.label;
      },
      get capabilities() {
        return activeChosen.brain.capabilities;
      },
      warm: () => activeChosen.brain.warm?.() ?? Promise.resolve(),
      stream: async function* (request: BrainRequest) {
        const lastMsg = request.messages[request.messages.length - 1];
        const isNewTurn = !lastMsg || lastMsg.role !== "tool";
        if (isNewTurn) {
          const latestSettings = self.effectiveSettings(project);
          const latestSig = JSON.stringify(latestSettings.brain);
          if (latestSig !== activeSig) {
            const prevCli = cliScopeOf(activeSettings.brain);
            const nextCli = cliScopeOf(latestSettings.brain);
            if (
              prevCli &&
              nextCli &&
              prevCli.providerId === nextCli.providerId &&
              prevCli.accountId === nextCli.accountId &&
              activeChosen.thread
            ) {
              activeChosen.thread.switchModel(nextCli.model);
              activeSettings = latestSettings;
              activeSig = latestSig;
              recentSwitchLabel = activeChosen.brain.label;
              emitModelLabel(activeChosen.brain.label);
              self.deps.log(`voice: switched live call model on ${nextCli.providerId} to ${nextCli.model ?? "default"}`);
            } else {
              const nextChosen = makeBrain(
                latestSettings,
                {
                  project,
                  name: assistant.store.getProfile().name,
                  museSession: null,
                  rememberMuseSession: (sessionId) => store.setMuseSession(conversation, sessionId),
                  onModelResolved: handleModelResolved,
                  onEarlySettle: (savedMs) => {
                    lastEarlySettleSavedMs = savedMs;
                  },
                },
                self.brainDeps(),
              );
              activeChosen = nextChosen;
              activeSettings = latestSettings;
              activeSig = latestSig;
              recentSwitchLabel = nextChosen.brain.label;
              emitModelLabel(nextChosen.brain.label);
              if (nextChosen.thread) {
                nextChosen.thread.announceInitialSwitch(nextChosen.brain.label);
              } else {
                pendingHttpSwitchLabel = nextChosen.brain.label;
              }
              if (nextChosen.problem) {
                socket.sendText(serialize({ type: "notice", level: "warn", text: nextChosen.problem }));
              }
              self.deps.log(`voice: switched live call brain to ${nextChosen.brain.label}`);
            }
          }
        }
        let effectiveRequest = request;
        if (pendingHttpSwitchLabel !== null && isNewTurn) {
          const switchedTo = pendingHttpSwitchLabel;
          pendingHttpSwitchLabel = null;
          const handoffPacket =
            request.messages.length > 2
              ? `\n\n${assistant.workingMemory.compactChatHistory({
                  sessionId: conversation,
                  project: project ?? "",
                  providerId: activeSettings.brain.kind,
                  reason: "provider_switch",
                  droppedMessages: request.messages,
                })}`
              : "";
          const note = `(System note: The user just switched your active model for this conversation to ${switchedTo}. Answer from your current model identity and do not repeat any previous model name mentioned in earlier turns.)${handoffPacket}`;
          effectiveRequest = {
            ...request,
            messages: request.messages.map((m, idx) =>
              idx === 0 && m.role === "system" ? { ...m, content: `${m.content}\n\n${note}` } : m,
            ),
          };
        }
        self.prioritizeTurn();
        yield* activeChosen.brain.stream(effectiveRequest);
      },
    };
    const id = `call-${randomUUID().slice(0, 8)}`;
    this.callConversations.set(id, conversation);
    if (this.callConversations.size > 128) {
      const oldestKey = this.callConversations.keys().next().value;
      if (oldestKey) this.callConversations.delete(oldestKey);
    }
    // The person can hang up from the screen ("end"), which closes the session from inside: the socket and the service follow.
    let opened: ActiveCall | null = null;
    const flightLog = this.flightLog();
    const session: VoiceSession = new VoiceSession({
      engines: set.engines,
      brain: liveBrain,
      host,
      ...(flightLog ? { flight: (line) => flightLog.append(conversation, line) } : {}),
      scheduler: this.scheduler,
      send: (message: ServerMessage) => {
        if (message.type === "metrics") this.noteMetrics(message.metrics);
        socket.sendText(serialize(message));
      },
      sendAudio: (frame) => socket.sendBinary(frame),
      log: (line) => this.deps.log(`voice: ${line}`),
      config: { speed: settings.speed, debug: process.env["ANCILLA_VOICE_DEBUG"] === "1", ...(settings.interruptPilot ? { interruptPilot: true } : {}) },
      id,
      modelLabel: () => activeChosen.brain.label,
      takeEarlySettleSavedMs: () => {
        const v = lastEarlySettleSavedMs;
        lastEarlySettleSavedMs = null;
        return v;
      },
      onClosed: (reason) => {
        if (opened) void this.endCall(opened, reason);
      },
    });
    const call: ActiveCall = {
      id,
      conversation,
      deviceId,
      since: Date.now(),
      session,
      socket,
      ended: false,
      getThread: () => activeChosen.thread,
      getBrainLabel: () => activeChosen.brain.label,
    };
    opened = call;
    this.calls.set(id, call);
    try {
      await session.start({ ...hello, mode: hello.mode, thread: conversation });
    } catch (error) {
      await this.endCall(call, "the call could not start");
      throw error;
    }
    if (call.ended) {
      assertDeviceActive();
      throw new VoiceUnavailableError("This call was ended before starting.", 401);
    }
    if (activeChosen.problem) socket.sendText(serialize({ type: "notice", level: "warn", text: activeChosen.problem }));
    return {
      id,
      onAudio: (pcm) => session.onAudio(pcm),
      onMessage: (message) => session.onMessage(message),
      close: (reason) => this.endCall(call, reason),
    };
    });
  }

  async closeDeviceCalls(deviceId: string, reason = "device revoked"): Promise<void> {
    const matching = [...this.calls.values()].filter((c) => c.deviceId === deviceId);
    await Promise.all(matching.map((c) => this.endCall(c, reason)));
  }

  /**
   * Executes a single connected turn in `conversationId` using the desktop's configured brain + tools
   * (`propose_change`, `delegate_task`, `browse`, `use_connector`, `launch`, `inspect_project`, `recall`)
   * without requiring local Sherpa ONNX speech engines.
   */
  async runConnectedTurn(input: {
    conversationId: string;
    text: string;
    source?: "voice" | "text";
    project?: string | null;
    activeSessionId?: string | null;
    createIfMissing?: boolean;
    clientTurnId?: string | null;
    deviceId?: string | null;
    title?: string | null;
  }): Promise<ConnectedTurnResult> {
    if (this.closed) throw new VoiceUnavailableError("Ancilla is shutting down.", 503);
    const assistant = this.deps.assistant(true);
    if (!assistant) throw new VoiceUnavailableError("The assistant's memory could not be opened.", 503);
    const cleanText = input.text.trim();
    if (!cleanText) throw new ValidationError("text", "text is required");

    const clientTurnId = input.clientTurnId?.trim() || null;
    const deviceId = input.deviceId?.trim() || null;

    if (clientTurnId && deviceId) {
      const flightKey = `${deviceId}\0${clientTurnId}`;
      const existingFlight = this.inFlightConnectedTurns.get(flightKey);
      if (existingFlight) {
        const result = await existingFlight;
        return { ...result, deduplicated: true };
      }
      const runPromise = this.executeConnectedTurn(assistant, input, cleanText, clientTurnId, deviceId);
      this.inFlightConnectedTurns.set(flightKey, runPromise);
      try {
        return await runPromise;
      } finally {
        if (this.inFlightConnectedTurns.get(flightKey) === runPromise) {
          this.inFlightConnectedTurns.delete(flightKey);
        }
      }
    }

    return await this.executeConnectedTurn(assistant, input, cleanText, clientTurnId, deviceId);
  }

  private async executeConnectedTurn(
    assistant: AssistantService,
    input: {
      conversationId: string;
      text: string;
      source?: "voice" | "text";
      project?: string | null;
      activeSessionId?: string | null;
      createIfMissing?: boolean;
      clientTurnId?: string | null;
      deviceId?: string | null;
      title?: string | null;
    },
    cleanText: string,
    clientTurnId: string | null,
    deviceId: string | null,
  ): Promise<ConnectedTurnResult> {
    const store = new ConversationStore(assistant.store);

    let existingUserRow: Record<string, unknown> | undefined;
    if (clientTurnId && deviceId && assistant.store.schema().version >= 10) {
      const existingRows = assistant.store.all(
        `SELECT us.utterance_id, us.server_seq, us.role, u.turn, u.text
         FROM utterance_sync us
         LEFT JOIN utterances u ON u.id = us.utterance_id
         WHERE us.device_id = ? AND us.client_turn_id = ?
         ORDER BY us.server_seq ASC`,
        [deviceId, clientTurnId],
      );
      if (existingRows.length > 0) {
        const userRow = existingRows.find((r) => String(r.role) === "user" && r.utterance_id);
        const asstRow = existingRows.find((r) => String(r.role) === "assistant" && r.utterance_id);
        if (asstRow) {
          const maxSeq = Math.max(...existingRows.map((r) => Number(r.server_seq)));
          const turnNum = Number(userRow?.turn ?? asstRow.turn ?? 0);
          return {
            ok: true,
            conversationId: input.conversationId,
            turn: turnNum,
            userUtterance: userRow?.utterance_id
              ? {
                  id: Number(userRow.utterance_id),
                  turn: Number(userRow.turn ?? turnNum),
                  text: String(userRow.text ?? ""),
                  serverSeq: Number(userRow.server_seq),
                }
              : null,
            assistantUtterance: {
              id: Number(asstRow.utterance_id),
              turn: Number(asstRow.turn ?? turnNum),
              text: String(asstRow.text ?? ""),
              serverSeq: Number(asstRow.server_seq),
            },
            serverSeq: maxSeq,
            toolsRan: [],
            pendingApprovals: this.deps.authorizations?.list() ?? [],
            deduplicated: true,
          };
        }
        existingUserRow = userRow;
      }
    }

    if (!store.exists(input.conversationId)) {
      if (input.createIfMissing) {
        store.createWithId(input.conversationId, input.project === undefined ? this.settings.get().defaultProject : input.project, input.title ?? "");
      } else {
        throw new NotFoundError("Conversation");
      }
    }

    const conv = store.get(input.conversationId);
    const effectiveProject = conv?.project ?? null;

    await this.deps.ensureProviderReady?.();
    const activeSettings = this.effectiveSettings(effectiveProject);
    const chosen = makeBrain(
      activeSettings,
      {
        project: effectiveProject,
        name: assistant.store.getProfile().name,
        museSession: store.museSession(input.conversationId),
        rememberMuseSession: (sessionId) => store.setMuseSession(input.conversationId, sessionId),
        workingMemoryCompactor: (sid, earlier) =>
          assistant.workingMemory.compactChatHistory({
            sessionId: sid,
            project: effectiveProject ?? "",
            providerId: activeSettings.brain.kind,
            reason: "muse_48k_rotation",
            droppedMessages: earlier,
          }),
      },
      this.brainDeps(),
    );

    const turnComputerTools = this.deps.computer
      ? new ComputerTools({
          ...this.deps.computer,
          focusedSessionId: () => (input.activeSessionId !== undefined ? input.activeSessionId ?? null : undefined),
          projectCwd: () => effectiveProject,
        })
      : null;
    const ownCall = [...this.calls.values()].find(c => !c.ended && c.deviceId === deviceId && c.conversation === input.conversationId);
    const host = new AssistantVoiceHost({
      ...(turnComputerTools
        ? {
            liveControls: {
              spec: controlTool(Boolean(ownCall), true),
              run: async (call, context) => {
                try {
                  const parsed = JSON.parse(call.arguments || "{}") as unknown;
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const ext = await turnComputerTools.runControlAppExtension(parsed as Record<string, unknown>, context);
                    if (ext !== null) return ext;
                  }
                } catch {
                  /* fall through */
                }
                return ownCall
                  ? ownCall.session.controlFromModel(call, context)
                  : { ok: false, text: "That call control requires an active voice call." };
              },
            },
          }
        : {}),
      assistant,
      conversations: store,
      conversationId: input.conversationId,
      settings: () => this.effectiveSettings(effectiveProject),
      hub: this.hub,
      project: () => effectiveProject,
      ...(input.activeSessionId !== undefined ? { activeSessionId: () => input.activeSessionId ?? null } : {}),
      harness: this.deps.harness ?? null,
      ...(this.deps.browse ? { browse: this.deps.browse } : {}),
      ...(this.deps.connectors ? { connectors: this.deps.connectors } : {}),
      ...(this.deps.workspace ? { workspace: this.deps.workspace } : {}),
      ...(this.deps.computer ? { computer: this.deps.computer } : {}),
      ...(this.deps.authorizations ? { authorizations: this.deps.authorizations } : {}),
      liveState: () => ({ activeModel: chosen.brain.label, recentSwitch: null }),
      ...(this.deps.workers ? { workers: this.deps.workers } : {}),
      knownModels: () => [
        ...(this.deps.museCatalogModels?.() ?? []),
        ...(this.deps.localModels?.() ?? []),
        ...(this.deps.workers?.().map((w) => w.label) ?? []),
      ],
      ...(this.deps.onUtteranceRecorded ? { onUtteranceRecorded: this.deps.onUtteranceRecorded } : {}),
      log: (line) => this.deps.log(line),
    });

    const source = input.source ?? "text";
    const turn = existingUserRow ? Number(existingUserRow.turn) : store.maxTurn(input.conversationId) + 1;

    let approvalOutcomeNote: string | null = null;
    const pending = host.pendingApproval?.() ?? null;
    if (pending && !pending.inFlightMuse && turn > pending.createdTurn && host.decideApproval) {
      const intent = parseUserAuthorizationIntent(cleanText);
      if (intent !== null) {
        const res = await host.decideApproval(pending.id, intent === "allow");
        approvalOutcomeNote = `[The user ${intent === "allow" ? "authorized" : "declined"} the pending request "${pending.title}". Outcome: ${res.message}]`;
      }
    }

    const rawAction = ownCall ? ownCall.session.requestedControl(cleanText, source) : directLiveAction(cleanText, host.persona().name);
    const action =
      !ownCall &&
      rawAction &&
      typeof rawAction === "object" &&
      (rawAction.kind === "press_control" || rawAction.kind === "set_field")
        ? null
        : rawAction;
    const control = action && ownCall
      ? await ownCall.session.applyLiveAction(action)
      : action && typeof action === "string" && action.startsWith("open_") && this.deps.computer?.ancilla
        ? await this.deps.computer.ancilla.execute("navigate", { tab: action.slice(5) }, { turn, isPreAuthorized: this.deps.computer.isPreAuthorized() })
        : action
          ? { ok: false, text: "There is no active call in this conversation on this device." }
          : null;
    const assignment = control
      ? { text: control.text, ...(control.ok ? { tool: "control_app" } : {}) }
      : await host.assignNamed(cleanText, turn, clientTurnId ? JSON.stringify([deviceId, clientTurnId]) : undefined, source);
    const toolsRan: string[] = assignment?.tool ? [assignment.tool] : [];
    let fullReply = assignment?.text ?? "";
    let failed = false;
    if (!assignment) {
      let priorHistory = store.history(input.conversationId, 40);
      if (existingUserRow && priorHistory.length > 0 && priorHistory[priorHistory.length - 1]?.role === "user") {
        priorHistory = priorHistory.slice(0, -1);
      }
      const talker = isTalkerBrain(chosen.brain.capabilities);
      const standalone = talker && !pending && !approvalOutcomeNote && standaloneQuestion(cleanText, priorHistory);
      const context = standalone ? null : await host.context(cleanText, source);
      const detected = guessLanguage(cleanText);
      const replyLang = detected === "unknown" ? "en" : detected;
      const availableTools = standalone ? [] : host.tools();
      const hasMachineTools = availableTools.some((t) => MACHINE_TOOL_NAMES.has(t.name));
      const prompt = standalone ? { ...standalonePrefix(host.persona()), context: "" } : buildSystemPrompt(host.persona(), new Date(this.scheduler.now()), replyLang, {
        compact: talker,
        codeSwitched: hasCodeSwitch(cleanText),
        liveState: host.liveState(),
        liveControls: availableTools.some((t) => t.name === "control_app"),
        hasHarness: availableTools.some((t) => t.name === "read_thread"),
        machineControl: hasMachineTools,
      });
      const fullContext = [approvalOutcomeNote, context, prompt.context]
        .filter((part): part is string => Boolean(part && part.trim() !== ""))
        .join("\n\n");

      const base: ChatMessage[] = [
        { role: "system", content: prompt.system },
        ...(standalone ? [] : priorHistory),
        { role: "user", content: fullContext !== "" ? `${fullContext}\n\n${cleanText}` : cleanText, rawUserText: cleanText },
      ];
      const tools = standalone
        ? []
        : selectToolsForTurn(cleanText, availableTools, [], {
            talker,
            prefixCache: chosen.brain.capabilities.prefixCache === true,
            hasHistory: priorHistory.length > 0,
            includeMachineTools: hasMachineTools,
          });
      const rounds: ChatMessage[] = [];
      const abort = new AbortController();
      if (talker && !standalone) {
        const prepared = await new TalkerTurn().prepare(cleanText, host, replyLang, { turn, signal: abort.signal });
        if (prepared.say) {
          fullReply = prepared.say;
        } else if (prepared.rounds.length > 0) {
          rounds.push(...prepared.rounds);
          for (const line of prepared.ran) {
            const toolName = line.split(" -> ")[0]?.trim();
            if (toolName) toolsRan.push(toolName);
          }
        }
      }
      if (!fullReply) {
        let narrationPrefix = "";
        let preambleFallback = "";
        let finalRoundText = "";
        for (let round = 1; round <= 6; round += 1) {
          const calls: ToolCall[] = [];
          let roundText = "";
          this.prioritizeTurn();
          for await (const event of chosen.brain.stream({
            messages: [...base, ...rounds],
            tools: round > 5 ? [] : tools,
            signal: abort.signal,
          })) {
            if (event.type === "text") {
              roundText += event.delta;
            } else if (event.type === "tool") {
              calls.push(event.call);
            } else if (event.type === "error") {
              failed = true;
              if (!roundText && !finalRoundText && !preambleFallback) roundText = event.message;
            }
          }
          if (failed || calls.length === 0) {
            finalRoundText = roundText;
            break;
          }
          if (roundText.trim()) {
            preambleFallback = roundText;
          }
          rounds.push({ role: "assistant", content: roundText, toolCalls: calls });
          const roundImages: ChatImage[] = [];
          const MAX_ROUND_IMAGES = 4;
          const MAX_ROUND_IMAGE_BYTES = 8 * 1024 * 1024;
          let roundImageBytes = 0;
          for (const call of calls) {
            const result = await host.runTool(call, { turn, signal: abort.signal });
            toolsRan.push(call.name);
            if (result.narration && !narrationPrefix && !preambleFallback) {
              narrationPrefix = result.narration;
            }
            rounds.push({
              role: "tool",
              toolCallId: call.id,
              name: call.name,
              content: result.text,
              ...(result.narration ? { spokenNarration: result.narration } : {}),
            });
            if ("images" in result && Array.isArray((result as { images?: unknown }).images)) {
              for (const img of (result as { images: readonly ChatImage[] }).images) {
                if (!img || typeof img.base64Data !== "string" || typeof img.mediaType !== "string" || img.base64Data.length === 0) {
                  continue;
                }
                const estBytes = Math.ceil((img.base64Data.length * 3) / 4);
                if (roundImages.length < MAX_ROUND_IMAGES && roundImageBytes + estBytes <= MAX_ROUND_IMAGE_BYTES) {
                  roundImages.push({ base64Data: img.base64Data, mediaType: img.mediaType });
                  roundImageBytes += estBytes;
                }
              }
            }
          }
          if (roundImages.length > 0) {
            rounds.push({
              role: "user",
              content: "[Attached machine-control observation image(s). Inspect and continue.]",
              images: roundImages,
            });
          }
        }
        const cleanTextOut = (raw: string): string =>
          raw.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "").replace(/<tool_call>[\s\S]*$/gi, "").trim();
        fullReply = [narrationPrefix.trim(), cleanTextOut(finalRoundText) || cleanTextOut(preambleFallback)].filter(Boolean).join(" ");
      }
    }

    const assistantText = fullReply.trim() || (chosen.problem ? chosen.problem : "");
    if (failed && !assistantText) {
      throw new VoiceUnavailableError("The assistant could not complete this turn.", 502);
    }

    const committed = assistant.store.write(() => {
      const commitTurn = existingUserRow ? Number(existingUserRow.turn) : store.maxTurn(input.conversationId) + 1;
      const committedUser = existingUserRow
        ? {
            id: Number(existingUserRow.utterance_id),
            serverSeq: Number(existingUserRow.server_seq),
            text: String(existingUserRow.text ?? cleanText),
            newlyInserted: false,
          }
        : (() => {
            const saved = store.append(
              input.conversationId,
              { turn: commitTurn, role: "user", source, text: cleanText, at: assistant.store.now() },
              { clientTurnId, deviceId },
            );
            return saved
              ? { id: saved.id, serverSeq: saved.serverSeq, text: cleanText, newlyInserted: true }
              : null;
          })();
      const assistantSaved = assistantText
        ? store.append(
            input.conversationId,
            { turn: commitTurn, role: "assistant", source, text: assistantText, at: assistant.store.now() },
            { clientTurnId, deviceId },
          )
        : null;
      return { commitTurn, committedUser, assistantSaved };
    });

    if (committed.committedUser?.newlyInserted) {
      this.deps.onUtteranceRecorded?.({
        conversationId: input.conversationId,
        turn: committed.commitTurn,
        role: "user",
        serverSeq: committed.committedUser.serverSeq,
        source,
      });
    }
    if (committed.assistantSaved) {
      this.deps.onUtteranceRecorded?.({
        conversationId: input.conversationId,
        turn: committed.commitTurn,
        role: "assistant",
        serverSeq: committed.assistantSaved.serverSeq,
        source,
      });
    }

    const headSeq = Number(assistant.store.getMeta("companion_seq") ?? 0);
    const serverSeq = Math.max(headSeq, committed.assistantSaved?.serverSeq ?? 0, committed.committedUser?.serverSeq ?? 0);

    return {
      ok: true,
      conversationId: input.conversationId,
      turn: committed.commitTurn,
      userUtterance: committed.committedUser
        ? {
            id: committed.committedUser.id,
            turn: committed.commitTurn,
            text: committed.committedUser.text,
            serverSeq: committed.committedUser.serverSeq,
          }
        : null,
      assistantUtterance: committed.assistantSaved
        ? {
            id: committed.assistantSaved.id,
            turn: committed.commitTurn,
            text: assistantText,
            serverSeq: committed.assistantSaved.serverSeq,
          }
        : null,
      serverSeq,
      toolsRan,
      pendingApprovals: this.deps.authorizations?.list() ?? [],
      deduplicated: false,
    };
  }

  private async endCall(call: ActiveCall, reason: string): Promise<void> {
    if (call.ended) return;
    call.ended = true;
    this.calls.delete(call.id);
    try {
      await call.session.close(reason);
    } catch (error) {
      this.deps.log(`voice: closing the call failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      call.socket.close(1000, reason.slice(0, 120));
    } catch {
      /* the socket may be gone already */
    }
    if (this.calls.size === 0 && !this.closed) {
      this.scheduleUnload();
    }
  }

  private noteMetrics(metrics: TurnMetrics): void {
    this.recent.push(metrics);
    if (this.recent.length > KEEP_METRICS) this.recent.shift();
  }

  recentMetrics(): TurnMetrics[] {
    return [...this.recent];
  }

  /** Creates a WriteGate/CapabilityGuard-enforced Speech-to-Speech transport wrapper for realtime audio providers. */
  createS2sTransport(opts: S2sTransportOptions): S2sVoiceTransport {
    return new S2sVoiceTransport(opts);
  }

  /** Ends all open calls and lets go of the models. */
  async close(): Promise<void> {
    this.closed = true;
    this.prioritizeTurn();
    this.cancelIdle();
    await Promise.all([...this.calls.values()].map((c) => this.endCall(c, "Ancilla is shutting down")));
    const set = this.engines;
    this.engines = null;
    if (set) await set.dispose().catch(() => undefined);
  }
}
