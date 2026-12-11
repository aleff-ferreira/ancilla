import { CALL_HOTWORDS, deferredHangup, directLiveAction, discussesControl, isCallTimer, namesRequestedControl, parseLiveAction, refersToHangup, timerAnswer, type LiveAction } from "./live-controls.js";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUserAuthorizationIntent } from "../assistant/launcher.js";
import type { BrainEvent, BrainProvider, ChatMessage, ToolCall } from "./brain.js";
import { pickVoice, toFloat, type AsrResult, type AsrStream, type Engines } from "./engines.js";
import { groundUtterance } from "./grounding.js";
import type { HostEvent, ToolResult, VoiceHost } from "./host.js";
import { DEFAULT_INTERRUPT_CONFIG, InterruptJudge, PlayoutLevels, isPureStop, type InterruptConfig } from "./interrupt.js";
import { TurnTrace } from "./metrics.js";
import { normalizeSpokenTechnical } from "./normalize.js";
import { buildSystemPrompt, didntCatchPhrase, failedPhrase, thinkingPhrase } from "./prompt.js";
import { ProsodyTracker, frameRms } from "./prosody.js";
import type { CallMode, ClientMessage, ServerMessage } from "./protocol.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import type { Scheduler } from "./scheduler.js";
import { SpeechOut } from "./speech.js";
import { isTalkerBrain, standalonePrefix, standaloneQuestion, TalkerTurn } from "./talker.js";
import { guessLanguage, hasCodeSwitch, isBackchannel, isStopIntent, paceForText, SpeechChunker, wordsOf, type Lang } from "./text.js";
import { selectToolsForTurn } from "./tool-router.js";
import { DEFAULT_TURN_CONFIG, TurnTaker, type AgentActivity, type FrameAux, type TurnConfig, type TurnEndReason, type TurnEvent } from "./turn.js";
import type { FlightLine } from "./flight.js";

/**
 * One voice call. Microphone audio goes in; speech comes out, and in between the call listens, decides when the person has
 * finished, asks a model what to say, says it a sentence at a time, and gives way when it is interrupted. Everything that
 * touches a model, an engine, the clock or the network is handed in, so the whole of it runs in a test.
 *
 * Work is done one thing at a time, in the order it arrived: audio frames and control messages go through one queue, so
 * that nothing here races with anything else. What takes long (a model, a tool, a sentence being said) runs beside the
 * queue and is only ever cancelled, never waited on, by the code that listens.
 */

export interface SessionConfig {
  turn: TurnConfig;
  /** How much past audio is kept, for the first words of a turn and for an interruption. */
  ringMs: number;
  /** How often the recogniser is asked what it has heard so far. */
  partialEveryMs: number;
  /** After this much quiet in a turn the recogniser is flushed, so its last words are there when the pause is judged. */
  flushAfterSilenceMs: number;
  /** Audio is made this far ahead of what has been played. */
  aheadMs: number;
  /** A model that has said nothing after this long is covered by a short phrase. */
  fillerAfterMs: number;
  /**
   * Speech that resumes within this long of a turn ending, before the reply is heard, continues that turn. A slow brain
   * (a Muse thread) has no such limit: until the first sound of the answer, what the person adds is the same turn.
   */
  mergeWindowMs: number;
  /**
   * For a slow brain: how much longer than the turn-taker's own verdict the call stays quiet before it asks, so that a
   * person who pauses between thoughts is asked once, not once per thought. Shorter when the words look finished, none for
   * a command. 0 asks at once, as for any other brain.
   */
  slowHoldMs: number;
  /** How long it must have been quiet before the assistant says something nobody asked for. */
  proactiveQuietMs: number;
  maxHistory: number;
  maxToolRounds: number;
  speed: number;
  /** Frames waiting to be processed beyond which new ones are dropped. */
  maxBacklogFrames: number;
  /** Writes what the turn-taker decided, and when, to the log: for finding out why a call did what it did. */
  debug: boolean;
  /**
   * The spoken-interruption pilot (see interrupt.ts): sound over the assistant's voice pauses it, and what the sound says
   * decides whether it is cut off or goes on. Off, the call is the one it has always been.
   */
  interruptPilot: boolean;
  /** The pilot's own settings, when they are not the defaults. */
  interrupt?: Partial<InterruptConfig>;
}

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  turn: DEFAULT_TURN_CONFIG,
  ringMs: 2000,
  partialEveryMs: 120,
  flushAfterSilenceMs: 224,
  aheadMs: 2400,
  fillerAfterMs: 1500,
  mergeWindowMs: 1200,
  slowHoldMs: 900,
  proactiveQuietMs: 2500,
  maxHistory: 40,
  maxToolRounds: 6,
  speed: 1,
  maxBacklogFrames: 160,
  debug: false,
  interruptPilot: false,
};

export interface SessionDeps {
  engines: Engines;
  brain: BrainProvider;
  host: VoiceHost;
  scheduler: Scheduler;
  send: (message: ServerMessage) => void;
  sendAudio: (frame: Buffer) => void;
  log: (line: string) => void;
  config?: Partial<SessionConfig>;
  id?: string;
  /** Optional dynamic label for the active brain/model, sent on `ready`. */
  modelLabel?: () => string;
  /** Drains any recent `eot_gate` latency savings measured by `MuseThreadBrain`. */
  takeEarlySettleSavedMs?: () => number | null;
  /** Called once when the call ends, whichever side ended it, so that whatever holds the connection can let it go. */
  onClosed?: (reason: string) => void;
  /** Where the flight recorder's lines go, one for every turn the call decided on: see `flight.ts`. */
  flight?: (line: FlightLine) => void;
}

const INPUT_RATE = 16;

/** The longest a task waits to be started while the person may be taking the floor from the reply it came from (pilot only). */
const HOLD_TASK_MAX_MS = 12_000;
/** A task also waits this long after the last sound of the person's voice: a turn begins a moment after the voice does. */
const HOLD_TASK_AFTER_VOICE_MS = 500;

const ECHO_NEVER_SUPPRESS = new Set([
  "yes", "yeah", "yep", "yup", "sure", "ok", "okay", "alright", "actually",
  "no", "nope", "not", "cancel", "never", "stop", "wait", "hold", "pause",
  "sim", "claro", "isso", "nao", "não", "pare", "para", "espera", "espere", "cancela", "cancele",
  "si", "sí", "vale", "deten", "detén",
]);

function hasContiguousSubphrase(words: readonly string[], heard: readonly string[], minLen: number): boolean {
  if (heard.length < minLen || words.length < minLen) return false;
  for (let i = 0; i + minLen <= heard.length; i++) {
    if (hasContiguousPhrase(words, heard.slice(i, i + minLen))) return true;
  }
  return false;
}

function int16Rms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = (pcm[i] as number) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / pcm.length);
}

function medianValue(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function containsPersonaWakeWord(text: string, personaName: string): boolean {
  const cleanPersona = personaName.trim().toLowerCase();
  if (cleanPersona.length < 3) return false;
  const lower = text.toLowerCase();
  if (lower.includes(cleanPersona)) return true;
  return lower.includes("ancilla") || lower.includes("glados");
}

function hasContiguousPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0 || words.length < phrase.length) return false;
  for (let i = 0; i + phrase.length <= words.length; i++) {
    let match = true;
    for (let k = 0; k < phrase.length; k++) {
      if (words[i + k] !== phrase[k]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

class SampleRing {
  private readonly buf: Float32Array;
  private end = 0;

  constructor(private readonly capacity: number) {
    this.buf = new Float32Array(capacity);
  }

  get total(): number {
    return this.end;
  }

  append(samples: Float32Array): void {
    for (let i = 0; i < samples.length; i++) this.buf[(this.end + i) % this.capacity] = samples[i] as number;
    this.end += samples.length;
  }

  /** The samples from absolute position `from` to now, as far back as they are still held. */
  read(from: number): Float32Array {
    const start = Math.max(from, this.end - this.capacity, 0);
    const out = new Float32Array(Math.max(0, this.end - start));
    for (let i = 0; i < out.length; i++) out[i] = this.buf[(start + i) % this.capacity] as number;
    return out;
  }
}

/** What the flight recorder keeps of a turn while it is still going. */
interface FlightTurn {
  turn: number | null;
  endReason: string;
  silenceMs: number | null;
  speechMs: number | null;
  streamer: string | null;
  reread: string;
  text: string;
  confidence: number | null;
  /** Set by whatever knows best what became of the turn; the place that writes the line falls back to its own word. */
  fate: string | null;
  rules: string[];
  fragments: number;
  runs: number;
  cancelled: number;
  firstTokenMs: number | null;
  settled: boolean;
}

/**
 * What the person said in a turn that has ended, kept back a little longer because a slow brain is asked once for a
 * thought and not once per pause. It is answered when the quiet has lasted, and joined to what they add if they go on.
 */
interface HeldTurn {
  text: string;
  trace: TurnTrace;
  prewarmed: { text: string; promise: Promise<string | null> } | null;
  candidateNote: string | null;
  fragments: number;
  flight: FlightTurn;
  /** Stops the timer that answers it; null while the person is speaking again. */
  cancel: (() => void) | null;
  /** The person is speaking again, so the timer is stopped until that turn is over. */
  paused: boolean;
}

interface Reply {
  id: number;
  turn: number;
  userText: string | null;
  source: "voice" | "text" | "event";
  abort: AbortController;
  speech: SpeechOut;
  chunker: SpeechChunker;
  trace: TurnTrace | null;
  full: string;
  startedAt: number;
  aborted: boolean;
  fillerUsed: boolean;
  cancelFiller: (() => void) | null;
  cancelTrailingFlush: (() => void) | null;
  sentFirstToken: boolean;
  completedTools: string[];
  flight: FlightTurn | null;
  /** Requests to the brain that have not ended, and when the first was made. */
  brainOpen: number;
  brainStartedAt: number | null;
}

export class VoiceSession {
  private readonly cfg: SessionConfig;
  private readonly customPostAgentGrace: boolean;
  private readonly ring: SampleRing;
  private readonly prosody = new ProsodyTracker();
  private taker: TurnTaker;
  /** The pilot's judge of sound over the assistant's voice, when the pilot is on and the page can pause; null otherwise. */
  private judge: InterruptJudge | null = null;
  private playout: PlayoutLevels | null = null;
  /** When the person last cut a reply off with a stop word: what they say next, if it is only that, is not answered. */
  private stopInterruptAt = -Infinity;
  private chain: Promise<void> = Promise.resolve();
  private carry = new Float32Array(0);
  private backlog = 0;
  private droppedNotice = 0;

  private mode: CallMode = "hands-free";
  private muted = false;
  private micAutoPaused = false;
  private pttDown = false;
  private screenControls = false;
  private confirmHangupUntil = -Infinity;
  private askedHangupTime = false;
  private cancelHangupTimer: (() => void) | null = null;
  private controlId = 0;
  private readonly pendingControls = new Map<number, (ok: boolean) => void>();
  private closed = false;
  private started = false;
  private echoCancelled = false;
  private lang: string | null = null;
  private userLang: Lang = "unknown";

  private stream: AsrStream | null = null;
  private userText = "";
  private flushed = false;
  private flushedAtSample = 0;
  private lastPartialAt = -Infinity;
  private lastLevelAt = 0;
  private lastSpeaking = false;
  private turnFrameRms: number[] = [];
  private foregroundRms = 0;
  private continuousTurnMs = 0;

  private agent: AgentActivity = "idle";
  private assistantAskedQuestion = false;
  private reply: Reply | null = null;
  private replyCounter = 0;
  private utteranceCounter = 0;
  private turnCounter = 0;
  private thread: string | null = null;
  private history: ChatMessage[] = [];
  private readonly recentToolNames = new Set<string>();
  private readonly talkerTurn = new TalkerTurn();
  private lastTurnEndAt = -Infinity;
  private pendingMerge: { text: string; turn: number; count: number } | null = null;
  /** The words of a turn that has ended, waiting out a little more quiet before a slow brain is asked. */
  private held: HeldTurn | null = null;
  /** Rules that fired with no turn to tell them to (an echo dismissed while the call was quiet): told to the next turn. */
  private looseRules: string[] = [];
  private speculativeContext: { text: string; promise: Promise<string | null> } | null = null;
  private abortedToolNotes: string[] = [];
  private echoDismissedAtSample = 0;
  private consumedUpToSample = 0;
  private echoDismissedUntilQuiet = false;
  private recentSpoken: Array<{ at: number; words: string[] }> = [];
  private readonly pendingSay: HostEvent[] = [];
  /** The news waiting for the call to open, said once after a moment's quiet; dropped if the person speaks first. */
  private openingSay: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeApprovals: (() => void) | null = null;
  private cancelTick: (() => void) | null = null;
  /** With `debug` on, the audio the call received, as raw 16 kHz PCM, for listening to what the server heard. */
  private debugAudio: WriteStream | null = null;
  readonly id: string;

  constructor(private readonly deps: SessionDeps) {
    this.customPostAgentGrace = deps.config?.turn?.postAgentGraceMs !== undefined;
    this.cfg = { ...DEFAULT_SESSION_CONFIG, ...(deps.config ?? {}) };
    this.cfg.turn = { ...this.cfg.turn, frameMs: deps.engines.vad.frameSamples / INPUT_RATE };
    this.ring = new SampleRing(Math.round(this.cfg.ringMs * INPUT_RATE));
    this.taker = new TurnTaker(this.cfg.turn);
    this.id = deps.id ?? `call-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** A fresh turn-taker; with the pilot, one that hands sound over the assistant's voice to the judge. */
  private newTaker(): TurnTaker {
    if (!this.judge) return new TurnTaker(this.cfg.turn);
    this.judge.restart(this.agent === "speaking");
    return new TurnTaker(this.cfg.turn, this.judge);
  }

  /** The pilot has paused the voice and can no longer follow the sound that did it: the voice goes on. */
  private releasePause(): void {
    if (!this.judge?.paused) return;
    this.playout?.resume(this.deps.scheduler.now());
    this.send({ type: "resume", utterance: this.reply?.speech.utterance ?? this.utteranceCounter });
  }

  /** Turns of the person that have ended and are being read (the recogniser's last words are awaited): what comes of them is not known yet. */
  private turnsBeingRead = 0;

  /** Whether the person may be taking the floor from the reply that is current: their voice is held, they are speaking, or what they said is being read. */
  private personMayBeTakingTheFloor(): boolean {
    return (
      this.judge?.paused === true ||
      this.taker.inTurn ||
      this.turnsBeingRead > 0 ||
      this.taker.quietForMs(this.nowMs()) < HOLD_TASK_AFTER_VOICE_MS
    );
  }

  /**
   * With the pilot, a task is not started from a reply while the person may be taking the floor from it: its voice is held
   * for a sound it could not explain, they are speaking now, or what they said is still being read. If they take the floor
   * the task is never started; if not it starts a moment late. The wait is bounded. False when the reply was cut off
   * meanwhile.
   */
  private async holdForPerson(reply: Reply): Promise<boolean> {
    const until = this.deps.scheduler.now() + HOLD_TASK_MAX_MS;
    while (!reply.aborted && this.personMayBeTakingTheFloor() && this.deps.scheduler.now() < until) {
      await new Promise<void>((resolve) => this.deps.scheduler.after(40, resolve));
    }
    return !reply.aborted;
  }

  /** What the person said is a stop word and no more, and it came right after they cut a reply off with one. */
  private isPureStop(text: string): boolean {
    return isPureStop(text) && this.deps.scheduler.now() - this.stopInterruptAt < 8000;
  }

  private syncTurnCounterFloor(): void {
    const existing = this.deps.host.maxTurn?.(this.thread) ?? 0;
    if (existing > this.turnCounter) this.turnCounter = existing;
  }

  private syncExpectAnswer(): void {
    this.taker.setExpectAnswer(this.assistantAskedQuestion || Boolean(this.deps.host.pendingApproval?.()));
  }

  private updateQuestionState(text: string): void {
    this.assistantAskedQuestion = text.includes("?");
    this.syncExpectAnswer();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Coming in

  /** Opens the call: the engines are warmed, the earlier turns of the thread are loaded and the client is told it can speak. */
  async start(hello: Extract<ClientMessage, { type: "hello" }>): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    if (this.cfg.debug) {
      try {
        const dir = join(tmpdir(), "ancilla-voice-debug");
        mkdirSync(dir, { recursive: true });
        this.debugAudio = createWriteStream(join(dir, `${this.id}.pcm`));
        this.deps.log(`debug: the audio of this call is written to ${join(dir, `${this.id}.pcm`)} (16 kHz, mono, signed 16-bit)`);
      } catch {
        this.debugAudio = null;
      }
    }
    this.mode = hello.mode;
    this.screenControls = hello.appControls === true;
    this.echoCancelled = hello.echoCancelled;
    // The pilot needs a page that can pause the voice and a browser that cancels the echo; without either the call is the usual one.
    if (this.cfg.interruptPilot && hello.pause === true && hello.echoCancelled && hello.mode === "hands-free") {
      this.judge = new InterruptJudge({ looksLikeEcho: (text) => this.looksLikeEcho(text) }, { ...DEFAULT_INTERRUPT_CONFIG, ...(this.cfg.interrupt ?? {}) });
      this.playout = new PlayoutLevels(this.deps.engines.tts.sampleRate);
    }
    if (!this.customPostAgentGrace) {
      this.cfg.turn = { ...this.cfg.turn, postAgentGraceMs: hello.echoCancelled ? 80 : 220 };
      this.taker = this.newTaker();
    } else if (this.judge) {
      this.taker = this.newTaker();
    }
    this.lang = hello.lang;
    this.userLang = hello.lang
      ? hello.lang.toLowerCase().startsWith("pt")
        ? "pt"
        : hello.lang.toLowerCase().startsWith("es")
          ? "es"
          : hello.lang.toLowerCase().startsWith("en")
            ? "en"
            : "unknown"
      : "unknown";
    const { engines, host } = this.deps;
    try {
      const warm = [engines.asr.warm?.(), engines.tts.warm?.()].filter((x): x is Promise<void> => x !== undefined);
      await Promise.all(warm);
    } catch (error) {
      this.deps.log(`the voice engines could not be warmed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.closed) return;
    this.thread = hello.thread;
    this.history = host.history(hello.thread);
    this.syncTurnCounterFloor();
    const lastHist = this.history[this.history.length - 1];
    this.updateQuestionState(lastHist && lastHist.role === "assistant" ? lastHist.content : "");
    this.unsubscribe = host.subscribe((event) => this.onHostEvent(event));
    if (host.subscribeApprovals) {
      this.unsubscribeApprovals = host.subscribeApprovals((request) => {
        this.syncExpectAnswer();
        this.send({ type: "approval", request });
      });
    }
    const voice = pickVoice(engines.tts.voices, this.langCode(), host.persona().voice);
    this.send({
      type: "ready",
      session: this.id,
      sampleRate: engines.tts.sampleRate,
      engine: `${engines.asr.id} + ${engines.tts.id}`,
      voice: voice?.id ?? "",
      lang: this.lang,
      resumed: this.history.length > 0,
      model: this.deps.modelLabel?.() ?? this.deps.brain.label,
    });
    const pendingApproval = host.pendingApproval?.() ?? null;
    if (pendingApproval) {
      this.send({
        type: "approval",
        request: {
          id: pendingApproval.id,
          kind: pendingApproval.kind,
          title: pendingApproval.title,
          detail: pendingApproval.detail,
          allowLabel: pendingApproval.allowLabel,
          denyLabel: pendingApproval.denyLabel,
        },
      });
    }
    try {
      for (const event of host.activeTasks?.() ?? []) {
        this.send({ type: "task", id: event.id, title: event.title, status: event.status, note: event.note ?? null });
      }
    } catch (error) {
      this.deps.log(`the active tasks for the call could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.send({ type: "state", state: "listening" });
    try {
      this.openingSay = host.opening?.() ?? null;
    } catch (error) {
      this.deps.log(`the news for the opening of the call could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.scheduleTick();
  }

  /** A frame of microphone audio (16 kHz mono). */
  onAudio(pcm: Int16Array): void {
    if (this.closed || !this.started || this.muted || this.micAutoPaused) return;
    this.debugAudio?.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    const samples = toFloat(pcm);
    const merged = new Float32Array(this.carry.length + samples.length);
    merged.set(this.carry, 0);
    merged.set(samples, this.carry.length);
    const size = this.deps.engines.vad.frameSamples;
    let at = 0;
    while (merged.length - at >= size) {
      const frame = merged.slice(at, at + size);
      at += size;
      if (this.backlog >= this.cfg.maxBacklogFrames) {
        if (++this.droppedNotice === 1) this.deps.log("the voice engine is behind real time: audio is being dropped");
        continue;
      }
      this.backlog++;
      this.enqueue(async () => {
        this.backlog--;
        await this.processFrame(frame);
      });
    }
    this.carry = merged.slice(at);
  }

  onMessage(message: ClientMessage): void {
    switch (message.type) {
      case "playback":
        this.playout?.reported(message.utterance, message.samples, this.deps.scheduler.now());
        if (this.reply?.trace && this.reply.speech.utterance === message.utterance && message.samples > 0 && this.reply.speech.started) {
          const trace = this.reply.trace;
          trace.firstPlayback ??= this.deps.scheduler.now();
          if (trace.firstAnswerSample !== null && Math.min(this.reply.speech.sentSamples, message.samples) > trace.firstAnswerSample) trace.firstAnswerPlayback ??= this.deps.scheduler.now();
        }
        if (this.reply && this.reply.speech.utterance === message.utterance) this.reply.speech.reportPlayed(message.samples);
        break;
      case "interrupt":
        this.enqueue(async () => {
          if (this.reply && this.reply.speech.utterance === message.utterance) this.reply.speech.reportPlayed(message.samples);
          this.interruptReply("the client");
        });
        break;
      case "text":
        this.enqueue(async () => {
          const trimmed = message.text.trim();
          const pending = this.deps.host.pendingApproval?.() ?? null;
          if (!(pending?.inFlightMuse && parseUserAuthorizationIntent(trimmed) !== null)) {
            this.interruptReply("typed text");
            this.cancelPendingReply();
          }
          const trace = new TurnTrace(this.turnCounter + 1);
          trace.speechEnd = trace.turnEnd = this.deps.scheduler.now();
          trace.endpointReason = "text";
          this.beginUserTurn(trimmed, "text", trace);
        });
        break;
      case "decide":
        this.enqueue(async () => {
          const pending = this.deps.host.pendingApproval?.() ?? null;
          const inFlightMuse = pending?.id === message.id && pending.inFlightMuse === true;
          const res = await this.deps.host.decideApproval?.(message.id, message.allow);
          if (!res) return;
          this.send({ type: "notice", level: res.ok ? "info" : "warn", text: res.message });
          if (!inFlightMuse && !this.reply && this.agent === "idle" && res.ok) {
            this.sayDirect(res.message, false);
          }
        });
        break;
      case "mute":
        this.enqueue(async () => {
          this.muted = message.on;
          if (message.on) {
            this.releasePause();
            this.disposeStream();
            this.taker = this.newTaker();
            this.rearmHeld();
            this.syncExpectAnswer();
            this.prosody.reset();
            this.continuousTurnMs = 0;
            this.carry = new Float32Array(0);
            this.send({ type: "state", state: "idle" });
          } else {
            if (this.micAutoPaused) {
              this.micAutoPaused = false;
              this.send({ type: "mic_paused", paused: false, reason: null });
            }
            this.send({ type: "state", state: this.agent === "idle" ? "listening" : this.agent });
          }
        });
        break;
      case "app_control_result":
        this.pendingControls.get(message.id)?.(message.ok);
        break;
      case "mode":
        this.enqueue(async () => {
          if (this.mode === message.mode) return;
          this.mode = message.mode;
          this.pttDown = false;
          this.disposeStream();
          this.userText = "";
          this.carry = new Float32Array(0);
          this.taker = this.newTaker();
          this.syncExpectAnswer();
        });
        break;
      case "resume_mic":
        this.enqueue(async () => {
          if (!this.micAutoPaused) return;
          this.micAutoPaused = false;
          this.continuousTurnMs = 0;
          this.carry = new Float32Array(0);
          this.taker = this.newTaker();
          this.syncExpectAnswer();
          this.send({ type: "mic_paused", paused: false, reason: null });
          if (!this.muted) {
            this.send({ type: "state", state: this.agent === "idle" ? "listening" : this.agent });
          }
        });
        break;
      case "ptt":
        this.enqueue(async () => this.onPushToTalk(message.down));
        break;
      case "ping":
        this.send({ type: "pong", t: message.t });
        break;
      case "context":
        this.deps.host.setUiContext?.({
          sessionId: message.sessionId,
          ...(message.project !== undefined ? { project: message.project } : {}),
          ...(message.route !== undefined ? { route: message.route } : {}),
        });
        break;
      case "end":
        void this.close("the client ended the call");
        break;
      case "hello":
        break;
    }
  }

  requestedControl(text: string, source: "voice" | "text" = "text"): LiveAction | null {
    const words = text.toLowerCase().replace(/[,.!?]+/g, " ").replace(/\s+/g, " ").trim();
    const confirming = this.deps.scheduler.now() <= this.confirmHangupUntil;
    this.confirmHangupUntil = -Infinity;
    if (confirming && /^(?:yes(?: please)?|please do|correct|go ahead)$/.test(words)) return "end_call";
    if (confirming && /^(?:no(?: thanks)?|keep it open|cancel)$/.test(words)) return "keep_call";
    if (source === "voice" && /^(?:and|i['’]?m) (?:the|this) call$/.test(words)) return "confirm_hangup";
    const action = (this.askedHangupTime ? timerAnswer(text) : null) ?? directLiveAction(text, this.deps.host.persona().name);
    this.askedHangupTime = false;
    return action;
  }

  async controlFromModel(call: ToolCall, context: { turn: number; signal: AbortSignal }): Promise<ToolResult> {
    const reply = this.reply;
    const action = parseLiveAction(call.arguments);
    if (!action || this.closed || !reply?.userText || reply.turn !== context.turn || context.signal.aborted) {
      return { ok: false, text: "No current user request is available for that control." };
    }
    if (isCallTimer(action) || deferredHangup(reply.userText) || discussesControl(reply.userText) || (action === "end_call" && !refersToHangup(reply.userText)) ||
        (typeof action === "object" && !namesRequestedControl(reply.userText, action))) {
      return { ok: false, text: "The user has not asked to apply that control now." };
    }
    return this.applyLiveAction(action);
  }

  async applyLiveAction(action: LiveAction): Promise<ToolResult> {
    if (this.closed) return { ok: false, text: "This call has already ended." };
    if (action === "confirm_hangup") {
      this.confirmHangupUntil = this.deps.scheduler.now() + 30000;
      return { ok: true, text: "Did you want me to end this call?" };
    }
    if (action === "keep_call") return { ok: true, text: "I’ll keep this call open." };
    if (isCallTimer(action)) {
      this.askedHangupTime = action.kind === "clarify_end_time";
      if (action.kind === "clarify_end_time") return { ok: false, text: "How long from now should I end this call? Give a duration in seconds, minutes, hours, or days." };
      const previous = this.cancelHangupTimer;
      if (action.kind === "schedule_end_call") {
        const due = this.deps.scheduler.now() + action.delayMs;
        this.cancelHangupTimer = this.deps.scheduler.after(action.delayMs, () => { void this.close("The scheduled call timer ended this call."); });
        previous?.();
        return { ok: true, text: "I’ll end this call at " + new Date(due).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "long" }) + "." };
      }
      previous?.();
      this.cancelHangupTimer = null;
      return previous ? { ok: true, text: "I cancelled the timer. This call will stay open." } : { ok: false, text: "This call has no hang-up timer." };
    }
    if (action === "end_call") {
      void this.close("You ended the call.");
      return { ok: true, text: "The call ended." };
    }
    if (action === "stop_speaking") {
      this.interruptReply("the user asked for silence");
      this.cancelPendingReply();
      return { ok: true, text: "Speech stopped." };
    }
    if (!this.screenControls) return { ok: false, text: "This client does not support that screen control." };
    const id = ++this.controlId;
    const ok = await new Promise<boolean>((resolve) => {
      const finish = (applied: boolean) => {
        cancelTimeout();
        this.pendingControls.delete(id);
        resolve(applied);
      };
      const cancelTimeout = this.deps.scheduler.after(3500, () => finish(false));
      this.pendingControls.set(id, finish);
      this.send({ type: "app_control", id, action });
    });
    if (ok) return { ok, text: "The app applied the control." };
    return { ok, text: typeof action === "object" ? "The app could not operate a single available control with that label." : "The app did not confirm the control." };
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelHangupTimer?.();
    this.cancelHangupTimer = null;
    for (const finish of this.pendingControls.values()) finish(false);
    this.cancelTick?.();
    this.unsubscribe?.();
    this.unsubscribeApprovals?.();
    const held = this.held;
    this.held = null;
    if (held) {
      held.cancel?.();
      this.settleFlight(held.flight, "call-ended", held.trace);
    }
    const r = this.reply;
    if (r) {
      r.aborted = true;
      r.abort.abort();
      r.cancelFiller?.();
      r.cancelTrailingFlush?.();
      r.cancelTrailingFlush = null;
      r.speech.abort();
      this.settleReplyFlight(r, "call-ended", null);
    }
    this.reply = null;
    this.disposeStream();
    this.debugAudio?.end();
    this.debugAudio = null;
    this.send({ type: "ended", reason });
    try {
      this.deps.onClosed?.(reason);
    } catch (error) {
      this.deps.log(`closing the call failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.chain.catch(() => undefined);
  }

  /** For tests and for the screen: what the call has said and heard, and what it is doing. */
  snapshot(): { history: ChatMessage[]; agent: AgentActivity; turns: number } {
    return { history: [...this.history], agent: this.agent, turns: this.turnCounter };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The queue

  private enqueue(job: () => Promise<void>): void {
    this.chain = this.chain.then(async () => {
      if (this.closed) return;
      try {
        await job();
      } catch (error) {
        this.deps.log(`the call hit an error: ${error instanceof Error ? error.message : String(error)}`);
        this.send({ type: "error", code: "internal", message: "Something went wrong in the call; it goes on." });
      }
    });
  }

  private send(message: ServerMessage): void {
    if (this.closed && message.type !== "ended") return;
    try {
      this.deps.send(message);
    } catch (error) {
      this.deps.log(`a message could not be sent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private nowMs(): number {
    return this.ring.total / INPUT_RATE;
  }

  private langCode(): string | null {
    if (this.lang) return this.lang.toLowerCase().split("-")[0] ?? null;
    return this.userLang === "unknown" ? null : this.userLang;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Listening

  private async processFrame(frame: Float32Array): Promise<void> {
    if (this.mode === "push-to-talk") {
      this.ring.append(frame);
      if (this.pttDown && this.stream) {
        await this.stream.accept(frame);
        await this.pollPartial();
      }
      return;
    }
    const prob = await this.deps.engines.vad.process(frame);
    const rms = frameRms(frame);
    this.ring.append(frame);
    if (this.echoDismissedUntilQuiet) {
      if (prob >= this.cfg.turn.offProb) this.echoDismissedAtSample = this.ring.total;
      else this.echoDismissedUntilQuiet = false;
    }
    if (this.taker.inTurn) {
      if (prob >= this.cfg.turn.offProb) {
        this.prosody.observeVoicedFrame(frame);
        this.turnFrameRms.push(rms);
      } else {
        const workerVap = this.stream?.vapProbability?.() ?? null;
        const prosodyProb = this.prosody.estimateEndProbability();
        this.taker.semanticEnd(workerVap !== null ? (prosodyProb !== null ? 0.5 * workerVap + 0.5 * prosodyProb : workerVap) : prosodyProb);
      }
      this.continuousTurnMs += this.cfg.turn.frameMs;
      if (this.continuousTurnMs >= 40_000 && wordsOf(this.userText).length >= 35) {
        this.micAutoPaused = true;
        this.continuousTurnMs = 0;
        this.speculativeContext = null;
        this.releasePause();
        this.disposeStream();
        this.taker = this.newTaker();
        this.rearmHeld();
        this.syncExpectAnswer();
        this.prosody.reset();
        this.turnFrameRms = [];
        this.send({
          type: "mic_paused",
          paused: true,
          reason: "Hands-free mic paused after 40s of continuous background audio.",
        });
        this.send({ type: "state", state: "idle" });
        return;
      }
    } else {
      this.continuousTurnMs = 0;
    }
    const t = this.nowMs();
    let aux: FrameAux | undefined;
    if (this.judge && this.playout) {
      // The quick reading of the detector runs on every frame: it has a state of its own, which skipped frames would spoil.
      const onsetProb = await this.deps.engines.vad.processOnset?.(frame);
      aux = { rms, ref: this.playout.levelAt(this.deps.scheduler.now()), ...(onsetProb !== undefined ? { onsetProb } : {}) };
    }
    const fed = await this.handleEvents(this.taker.frame(t, prob, aux), t);
    // Once the recogniser has been flushed it is fed nothing until the person speaks again: the quiet is not worth decoding,
    // and what is read at the pause stands ready when the turn ends.
    if (this.stream && !fed && !this.flushed) await this.stream.accept(frame);
    if (this.stream && !this.flushed && this.taker.trailingSilenceMs >= this.cfg.flushAfterSilenceMs) {
      this.flushed = true;
      this.flushedAtSample = this.ring.total;
      await this.stream.flush?.();
      this.lastPartialAt = -Infinity;
    }
    await this.pollPartial();
    this.reportLevel(prob);
  }

  private reportLevel(prob: number): void {
    const speaking = prob >= 0.5;
    const now = this.deps.scheduler.now();
    if (speaking !== this.lastSpeaking && now - this.lastLevelAt > 80) {
      this.lastSpeaking = speaking;
      this.lastLevelAt = now;
      this.send({ type: "level", speaking });
    }
  }

  /** Acts on what the turn-taker found. Returns whether the frame just processed went into a recogniser stream with it. */
  private async handleEvents(events: TurnEvent[], t: number): Promise<boolean> {
    let fed = false;
    for (const ev of events) {
      if (this.cfg.debug) this.deps.log(`turn-taker: ${ev.type} ${JSON.stringify({ ...ev, type: undefined })}`);
      switch (ev.type) {
        case "overlap_start":
          if (!this.stream) {
            await this.openStream(Math.round(ev.audioFrom * INPUT_RATE));
            fed = true;
          }
          break;
        case "overlap_end":
          if (this.stream && !this.taker.inTurn) this.disposeStream();
          break;
        case "speech_start": {
          this.prosody.reset();
          this.turnFrameRms = [];
          this.continuousTurnMs = 0;
          const lookbackMs = Math.max(
            this.cfg.turn.onsetFrames * this.cfg.turn.frameMs,
            ev.t - this.taker.currentSpeechStart,
          );
          const onsetSamples = Math.round(lookbackMs * INPUT_RATE);
          const recent = this.ring.read(Math.max(this.consumedUpToSample, this.ring.total - onsetSamples));
          const fSize = this.deps.engines.vad.frameSamples;
          for (let off = 0; off + fSize <= recent.length; off += fSize) {
            const sub = recent.subarray(off, off + fSize);
            const subRms = frameRms(sub);
            if (subRms > 0.005) {
              this.prosody.observeVoicedFrame(sub);
              this.turnFrameRms.push(subRms);
            }
          }
          this.onSpeechStart(ev.t);
          if (!this.stream) {
            await this.openStream(Math.round(ev.audioFrom * INPUT_RATE));
            fed = true;
          }
          break;
        }
        case "turn_end":
          await this.onTurnEnd(ev);
          break;
        case "noise":
          this.speculativeContext = null;
          this.prosody.reset();
          this.turnFrameRms = [];
          this.continuousTurnMs = 0;
          this.disposeStream();
          // A sound that was not a turn: what the person had said before it is still waiting to be answered.
          this.afterNothing();
          break;
        case "duck":
          this.send({ type: "duck", on: ev.on });
          break;
        case "pause":
          // The sound over the assistant's voice is not explained by the voice itself: it stops, keeping its place, until the words decide.
          if (!ev.renewal) {
            this.noteRule("paused");
            this.playout?.pause(this.deps.scheduler.now());
          }
          this.send({ type: "pause", utterance: this.reply?.speech.utterance ?? this.utteranceCounter, leaseMs: ev.leaseMs });
          break;
        case "resume":
          if (ev.reason === "agent-stopped") {
            // The reply its voice was held for is over (it ended or was replaced): what is held is dropped, not played late.
            this.noteRule("dropped:agent-stopped");
            this.playout?.clear();
            this.send({ type: "resume", utterance: this.reply?.speech.utterance ?? this.utteranceCounter, drop: true });
            break;
          }
          // It was not for the assistant (a sound of listening, its own voice, nothing that could be read): it goes on from where it stopped.
          this.noteRule(`resumed:${ev.reason}`);
          if (ev.reason === "echo") this.echoDismissedAtSample = this.ring.total;
          this.playout?.resume(this.deps.scheduler.now());
          this.send({ type: "resume", utterance: this.reply?.speech.utterance ?? this.utteranceCounter });
          break;
        case "settle": {
          // The sound has ended: the recogniser is asked to read what it has, and the words arrive as they do for any other.
          // A recogniser that can says when it is done, so that the wait is for that and not a guess about a busy machine.
          const stream = this.stream;
          if (!stream) break;
          if (stream.ackFlush && stream.flush) {
            this.taker.expectAck(true);
            stream.onFlushed = (flushedSeq) => {
              const resolvedSeq = flushedSeq ?? ev.seq;
              this.enqueue(async () => {
                if (this.stream !== stream) return;
                const at = this.nowMs();
                await this.handleEvents(this.taker.settled(at, resolvedSeq), at);
              });
            };
            void stream.flush({ ack: true, seq: ev.seq });
          } else {
            void stream.flush?.();
          }
          break;
        }
        case "barge_in":
          if (this.judge && ev.reason === "keyword") this.stopInterruptAt = this.deps.scheduler.now();
          this.interruptReply(`the person spoke (${ev.reason})`);
          break;
        case "speech_resume":
          this.speculativeContext = null;
          if (this.flushed && this.stream) {
            // The person goes on: the recogniser gets the stretch it was not fed, up to and including this frame.
            this.flushed = false;
            const missed = this.ring.read(this.flushedAtSample);
            if (missed.length > 0) await this.stream.accept(missed);
            fed = true;
          }
          this.flushed = false;
          break;
        case "backchannel":
          break;
        case "end_candidate": {
          // Pure speculative memory/context pre-warm while the endpoint pause is running (never writes to SQLite or mutates lastQuery).
          const candidate = normalizeSpokenTechnical(this.userText.trim());
          if (
            candidate !== "" &&
            !this.pendingMerge &&
            this.speculativeContext?.text !== candidate &&
            !(isTalkerBrain(this.deps.brain.capabilities) && standaloneQuestion(candidate, this.history)) &&
            this.deps.host.previewContext
          ) {
            this.speculativeContext = {
              text: candidate,
              promise: Promise.resolve(this.deps.host.previewContext(candidate, "voice")).then(
                (r) => r.text,
                () => null,
              ),
            };
          }
          break;
        }
      }
    }
    void t;
    return fed;
  }

  private lastMergedTurn: { turn: number; count: number } = { turn: 0, count: 0 };

  /** Whether the brain takes seconds to start an answer, so that it is asked once for a thought and never asked again for the same one. */
  private isSlow(): boolean {
    return this.deps.brain.capabilities?.slow === true;
  }

  private onSpeechStart(_t: number): void {
    const now = this.deps.scheduler.now();
    const held = this.held;
    if (held) {
      // The person goes on before anyone was asked: what they add is the same turn, and the clock on it stops until they are quiet again.
      held.cancel?.();
      held.cancel = null;
      held.paused = true;
    } else if (!this.pendingMerge) {
      this.syncTurnCounterFloor();
    }
    const r = this.reply;
    const awaitingInFlightMuse = this.deps.host.pendingApproval?.()?.inFlightMuse === true;
    if (r && !r.speech.started && !r.aborted && r.userText !== null && !awaitingInFlightMuse) {
      // The person is speaking again before they were answered. Soon after the last turn it is the same turn, carried on,
      // capped at 2 merges and 450 characters so ambient chatter never snowballs indefinitely. For a slow brain there is no
      // window: until the first sound of the answer they have heard nothing, so what they add continues the same turn.
      let merged = false;
      if (this.isSlow() || now - this.lastTurnEndAt <= this.cfg.mergeWindowMs) {
        const prevCount = this.lastMergedTurn.turn === r.turn ? this.lastMergedTurn.count : 0;
        if (prevCount < 2 && r.userText.length <= 450) {
          this.pendingMerge = { text: r.userText, turn: r.turn, count: prevCount + 1 };
          merged = true;
        }
      }
      this.cancelPendingReply(merged ? "merged" : "cancelled", merged ? "merged-into-next" : "speech-resumed");
    }
    this.send({ type: "state", state: "listening" });
  }

  private async openStream(fromSample: number): Promise<void> {
    const stream = await this.deps.engines.asr.open(this.lang, {
      vocabulary: [...CALL_HOTWORDS, ...(this.deps.host.vocabulary?.() ?? [])],
    });
    this.stream = stream;
    stream.onPartial = (result) => {
      this.enqueue(async () => {
        if (this.stream === stream) await this.applyPartialResult(stream, result.text);
      });
    };
    this.userText = "";
    this.flushed = false;
    this.lastPartialAt = this.deps.scheduler.now();
    const pre = this.ring.read(Math.max(fromSample, this.echoDismissedAtSample, this.consumedUpToSample));
    if (pre.length > 0) await stream.accept(pre);
  }

  private disposeStream(): void {
    const s = this.stream;
    this.stream = null;
    this.userText = "";
    if (s) {
      s.onPartial = undefined;
      try {
        s.dispose();
      } catch (error) {
        this.deps.log(`a recogniser stream would not close: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async pollPartial(): Promise<void> {
    const stream = this.stream;
    if (!stream) return;
    const now = this.deps.scheduler.now();
    if (now - this.lastPartialAt < this.cfg.partialEveryMs) return;
    this.lastPartialAt = now;
    const result = await stream.partial();
    await this.applyPartialResult(stream, result.text);
  }

  private async applyPartialResult(stream: AsrStream, nextText: string): Promise<void> {
    if (this.stream !== stream || nextText === this.userText) return;
    this.userText = nextText;
    const t = this.nowMs();
    if (this.agent === "speaking" && !this.taker.inTurn && !this.judge) {
      // Something over the assistant's voice that is the assistant's voice coming back is not the person.
      if (this.looksLikeEcho(nextText)) {
        this.noteRule("echo-dismissed");
        this.echoDismissedAtSample = this.ring.total;
        this.echoDismissedUntilQuiet = true;
        await this.handleEvents(this.taker.dismissOverlap(t), t);
        return;
      }
    }
    await this.handleEvents(this.taker.transcript(t, nextText), t);
    if (this.taker.inTurn && nextText.trim() !== "") this.send({ type: "partial", turn: this.turnCounter + 1, text: nextText });
  }

  private looksLikeEcho(text: string): boolean {
    const heard = wordsOf(text);
    if (heard.length === 0) return false;
    if (this.assistantAskedQuestion && heard.length <= 2 && parseUserAuthorizationIntent(text) !== null) return false;
    const now = this.deps.scheduler.now();
    if (heard.length < 3) {
      if (isStopIntent(text) || isBackchannel(text) || heard.some((w) => ECHO_NEVER_SUPPRESS.has(w))) return false;
      const recent = this.recentSpoken.filter((s) => now - s.at < 3500);
      if (recent.length === 0) return false;
      if (heard.length === 1) {
        const w = heard[0] ?? "";
        if (w.length < 4) return false;
        return recent.some(
          (s) =>
            now - s.at < 2500 &&
            (s.words[0] === w || s.words[s.words.length - 1] === w),
        );
      }
      return recent.some((s) => hasContiguousPhrase(s.words, heard));
    }
    if (this.echoCancelled) {
      const recent = this.recentSpoken.filter((s) => now - s.at < 2500);
      return recent.some((s) => hasContiguousSubphrase(s.words, heard, 2));
    }
    const spoken = new Set(this.recentSpoken.filter((s) => now - s.at < 8000).flatMap((s) => s.words));
    if (spoken.size === 0) return false;
    const hits = heard.filter((w) => spoken.has(w)).length;
    return hits / heard.length >= 0.8;
  }

  private async onTurnEnd(ev: Extract<TurnEvent, { type: "turn_end" }>): Promise<void> {
    let kept = false;
    this.turnsBeingRead++;
    try {
      kept = await this.judgeTurnEnd(ev);
    } finally {
      this.turnsBeingRead--;
      // What the person said before they went on, held for them, is not lost because what came after was nothing.
      if (!kept) this.afterNothing();
    }
  }

  /** Reads a finished turn. True when its words were handed on (answered, or held to be), false when it came to nothing. */
  private async judgeTurnEnd(ev: Extract<TurnEvent, { type: "turn_end" }>): Promise<boolean> {
    const now = this.deps.scheduler.now();
    const stream = this.stream;
    this.stream = null;
    this.lastTurnEndAt = now;
    const speechEndSample = Math.max(0, this.ring.total - Math.round(ev.silenceMs * INPUT_RATE));
    if (speechEndSample > this.consumedUpToSample) this.consumedUpToSample = speechEndSample;
    const turnMedianRms = medianValue(this.turnFrameRms);
    this.turnFrameRms = [];
    this.prosody.reset();
    this.continuousTurnMs = 0;

    let asrResult: AsrResult | null = null;
    let asrDoneAt = now;
    if (stream) {
      stream.onPartial = undefined;
      try {
        asrResult = await stream.finish();
      } finally {
        stream.dispose();
      }
      asrDoneAt = this.deps.scheduler.now();
    }
    const rawText = (asrResult?.text ?? "").trim();
    this.userText = "";
    const prewarmed = this.speculativeContext;
    this.speculativeContext = null;
    const flight = this.openFlight(ev, asrResult?.streamingText ?? null, rawText);
    if (rawText === "") {
      // Words of theirs that are waiting (held, or asked about and dropped when this speech began) are answered, and not apologised over.
      const waiting = this.hasWaiting();
      if (!waiting) this.pendingMerge = null;
      this.send({ type: "state", state: this.agent === "idle" ? "listening" : this.agent });
      // Someone clearly spoke and nothing could be made of it: say so, rather than let them wonder if they were heard.
      const said = !waiting && ev.speechMs >= 700 && this.agent === "idle" && !this.reply && Boolean(stream);
      if (said) this.sayDirect(didntCatchPhrase(this.replyLang()), false);
      this.settleFlight(flight, said ? "didnt-catch-empty" : "empty-silent");
      return false;
    }

    const normalized = normalizeSpokenTechnical(rawText);
    const grounded = groundUtterance({
      text: normalized,
      streamingText: asrResult?.streamingText ? normalizeSpokenTechnical(asrResult.streamingText) : undefined,
      tokens: asrResult?.tokens,
      tokenLogProbs: asrResult?.tokenLogProbs,
      vocabulary: this.deps.host.vocabulary?.() ?? [],
    });
    const text = grounded.text.trim();
    flight.text = text;
    if (grounded.meanLogProb !== null) flight.confidence = Math.round(Math.exp(Math.max(-10, grounded.meanLogProb)) * 1000) / 1000;

    if (
      this.mode === "hands-free" &&
      this.agent === "idle" &&
      !this.reply &&
      !this.pendingMerge &&
      !this.held &&
      !this.assistantAskedQuestion &&
      !this.deps.host.pendingApproval?.() &&
      isBackchannel(text) &&
      ev.speechMs < 750
    ) {
      this.send({ type: "state", state: "listening" });
      this.settleFlight(flight, "backchannel-drop");
      return false;
    }

    if (
      this.mode === "hands-free" &&
      this.foregroundRms >= 0.02 &&
      turnMedianRms > 0 &&
      turnMedianRms < 0.28 * this.foregroundRms &&
      grounded.meanLogProb !== null &&
      grounded.meanLogProb < -1.15 &&
      !containsPersonaWakeWord(text, this.deps.host.persona().name)
    ) {
      this.send({ type: "state", state: this.agent === "idle" ? "listening" : this.agent });
      this.settleFlight(flight, "quiet-drop");
      return false;
    }

    if (grounded.garbled && this.agent === "idle" && !this.reply) {
      if (this.hasWaiting()) {
        // What they added could not be made out; what they had already said is answered rather than lost.
        this.settleFlight(flight, "garbled-restored");
        return false;
      }
      this.pendingMerge = null;
      this.sayDirect(didntCatchPhrase(this.replyLang()), false);
      this.settleFlight(flight, "didnt-catch-garbled");
      return false;
    }

    if (turnMedianRms >= 0.015 && (grounded.meanLogProb === null || grounded.meanLogProb > -0.9)) {
      this.foregroundRms = this.foregroundRms === 0 ? turnMedianRms : this.foregroundRms * 0.75 + turnMedianRms * 0.25;
      this.judge?.setForeground(this.foregroundRms);
    }

    const trace = new TurnTrace(this.turnCounter + 1);
    trace.speechEnd = now - ev.silenceMs;
    trace.turnEnd = now;
    trace.asrFinal = asrDoneAt;
    trace.endpointReason = ev.reason;
    if (asrResult?.refineMs !== undefined) trace.asrRefineMs = asrResult.refineMs;
    if (asrResult?.snapshotHit !== undefined) trace.snapshotHit = asrResult.snapshotHit;
    if (grounded.meanLogProb !== null) trace.asrConfidence = Math.exp(Math.max(-10, grounded.meanLogProb));
    if (grounded.groundedEntities.length > 0) trace.groundedEntities = grounded.groundedEntities;

    const holdMs = this.holdFor(ev.reason, this.held ? `${this.held.text} ${text}` : text, (this.held?.fragments ?? 0) + 1);
    if (holdMs > 0) {
      this.holdCommit({ text, trace, prewarmed, candidateNote: grounded.candidateNote, flight }, holdMs);
      return true;
    }
    this.beginUserTurn(text, "voice", trace, prewarmed, grounded.candidateNote, flight);
    return true;
  }

  /**
   * How much longer a slow brain waits, after the turn-taker's verdict, before it is asked. A finished-looking sentence
   * waits a little, words that trail off a little more, anything unsure the full time, and a command not at all: "stop"
   * is answered at once. Nothing waits for a long turn, for a stop word, or while the call is waiting for an approval.
   */
  private holdFor(reason: TurnEndReason, text: string, fragments: number): number {
    if (!this.isSlow() || this.mode !== "hands-free" || this.cfg.slowHoldMs <= 0) return 0;
    if (directLiveAction(text, this.deps.host.persona().name)) return 0;
    if (reason === "command" || reason === "max-silence" || reason === "max-length") return 0;
    if (isStopIntent(text) || fragments > 4 || text.length > 450) return 0;
    if (this.deps.host.pendingApproval?.()) return 0;
    if (reason === "complete") return Math.round(this.cfg.slowHoldMs * 0.4);
    if (reason === "incomplete") return Math.round(this.cfg.slowHoldMs * 0.6);
    return this.cfg.slowHoldMs;
  }

  /** Keeps a turn back for `ms` of quiet before it is answered; joins it to the one it continues, when the person had gone on. */
  private holdCommit(
    part: { text: string; trace: TurnTrace; prewarmed: HeldTurn["prewarmed"]; candidateNote: string | null; flight: FlightTurn },
    ms: number,
  ): void {
    const earlier = this.held;
    earlier?.cancel?.();
    if (earlier) this.settleFlight(earlier.flight, "merged");
    const fragments = (earlier?.fragments ?? 0) + 1;
    part.flight.rules.push(`held:${ms}`);
    part.flight.fragments = fragments;
    const held: HeldTurn = {
      text: earlier ? `${earlier.text} ${part.text}`.replace(/\s+/g, " ").trim() : part.text,
      trace: part.trace,
      prewarmed: earlier ? null : part.prewarmed,
      candidateNote: part.candidateNote ?? earlier?.candidateNote ?? null,
      fragments,
      flight: part.flight,
      cancel: null,
      paused: false,
    };
    held.cancel = this.deps.scheduler.after(ms, () => this.enqueue(async () => this.commitHeld(held)));
    this.held = held;
  }

  private commitHeld(held: HeldTurn): void {
    if (this.held !== held || held.paused || this.closed) return;
    this.held = null;
    this.beginUserTurn(held.text, "voice", held.trace, held.prewarmed, held.candidateNote, held.flight);
  }

  /** The person was speaking again and it came to nothing: the held turn is answered after a short quiet of its own. */
  private rearmHeld(): void {
    const held = this.held;
    if (!held || !held.paused) return;
    held.paused = false;
    held.cancel = this.deps.scheduler.after(Math.min(400, this.cfg.slowHoldMs), () => this.enqueue(async () => this.commitHeld(held)));
  }

  /** Whether words of the person are waiting to be answered: held for a little more quiet, or asked about and dropped when they went on. */
  private hasWaiting(): boolean {
    return this.held !== null || (this.isSlow() && this.pendingMerge !== null && this.reply === null);
  }

  /**
   * What was said before a sound that came to nothing (a cough, words that could not be made out, a sound of listening)
   * is not lost: a held turn is answered after its quiet, and a question whose answer was dropped when the person began to
   * speak is asked again.
   */
  private afterNothing(): void {
    if (this.held) {
      this.rearmHeld();
      return;
    }
    const m = this.pendingMerge;
    if (!m || !this.isSlow() || this.reply) return;
    this.pendingMerge = null;
    const last = this.history[this.history.length - 1];
    if (last && last.role === "user") this.history.pop();
    const flight = this.newFlight("restored", m.text, ["restored-after-nothing"]);
    flight.turn = m.turn;
    this.lastMergedTurn = { turn: m.turn, count: m.count };
    this.startReply(m.turn, m.text, "voice", null, null, null, flight);
  }

  private async onPushToTalk(down: boolean): Promise<void> {
    if (this.mode !== "push-to-talk") return;
    this.pttDown = down;
    if (down) {
      this.interruptReply("push to talk");
      this.cancelPendingReply();
      this.disposeStream();
      if (!this.pendingMerge && !this.held) this.syncTurnCounterFloor();
      await this.openStream(this.ring.total);
      this.send({ type: "state", state: "listening" });
      return;
    }
    const stream = this.stream;
    this.stream = null;
    if (this.ring.total > this.consumedUpToSample) this.consumedUpToSample = this.ring.total;
    if (!stream) return;
    stream.onPartial = undefined;
    let asrResult: AsrResult | null = null;
    try {
      asrResult = await stream.finish();
    } finally {
      stream.dispose();
    }
    const rawText = (asrResult?.text ?? "").trim();
    this.userText = "";
    if (rawText !== "") {
      const normalized = normalizeSpokenTechnical(rawText);
      const grounded = groundUtterance({
        text: normalized,
        streamingText: asrResult?.streamingText ? normalizeSpokenTechnical(asrResult.streamingText) : undefined,
        tokens: asrResult?.tokens,
        tokenLogProbs: asrResult?.tokenLogProbs,
        vocabulary: this.deps.host.vocabulary?.() ?? [],
      });
      if (grounded.garbled && this.agent === "idle" && !this.reply) {
        this.pendingMerge = null;
        this.sayDirect(didntCatchPhrase(this.replyLang()), false);
        const dropped = this.newFlight("ptt", rawText, this.looseRules.splice(0));
        if (grounded.meanLogProb !== null) dropped.confidence = Math.round(Math.exp(Math.max(-10, grounded.meanLogProb)) * 1000) / 1000;
        this.settleFlight(dropped, "didnt-catch-garbled");
        return;
      }
      const text = grounded.text.trim();
      const now = this.deps.scheduler.now();
      const trace = new TurnTrace(this.turnCounter + 1);
      trace.speechEnd = trace.turnEnd = trace.asrFinal = now;
      trace.endpointReason = "ptt";
      if (asrResult?.refineMs !== undefined) trace.asrRefineMs = asrResult.refineMs;
      if (asrResult?.snapshotHit !== undefined) trace.snapshotHit = asrResult.snapshotHit;
      if (grounded.meanLogProb !== null) trace.asrConfidence = Math.exp(Math.max(-10, grounded.meanLogProb));
      if (grounded.groundedEntities.length > 0) trace.groundedEntities = grounded.groundedEntities;
      this.beginUserTurn(text, "voice", trace, null, grounded.candidateNote);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Answering

  private beginUserTurn(
    text: string,
    source: "voice" | "text",
    trace: TurnTrace | null,
    prewarmed: { text: string; promise: Promise<string | null> } | null = null,
    candidateNote: string | null = null,
    flight: FlightTurn | null = null,
  ): void {
    if (text === "") return;
    // The person has the floor, in words that could be made out (a cough does not take it): what the call would have opened
    // with is not said now, over the topic they chose, as if it were fresh.
    this.openingSay = null;
    this.speculativeContext = null;
    this.assistantAskedQuestion = false;
    this.syncExpectAnswer();

    const personaName = this.deps.host.persona().name;
    const newAction = this.requestedControl(text, source);
    const previousFragment = this.held?.text ?? this.pendingMerge?.text;
    if (newAction && previousFragment && !discussesControl(previousFragment)) {
      this.held?.cancel?.();
      this.settleFlight(this.held?.flight ?? null, "superseded-by-control");
      this.held = null;
      this.pendingMerge = null;
    }
    const held = this.held;
    if (held) {
      // Words that were being held for a slow brain, and the person has now said more (or typed): one turn, the earlier words first.
      held.cancel?.();
      this.held = null;
      if (source === "voice" && isStopIntent(text) && wordsOf(text).length <= 3) {
        // "Stop" over words that had not been asked about yet: they took them back.
        this.settleFlight(held.flight, "taken-back");
      } else {
        this.settleFlight(held.flight, "merged");
        text = `${held.text} ${text}`.replace(/\s+/g, " ").trim();
        prewarmed = null;
        if (flight) flight.fragments += held.fragments;
      }
    }

    if (
      this.pendingMerge &&
      ((isStopIntent(text) && wordsOf(text).length <= 3) || this.pendingMerge.text.length + 1 + text.length > 450)
    ) {
      this.pendingMerge = null;
    }

    let turn: number;
    let said = text;
    if (flight && this.pendingMerge) flight.fragments += this.pendingMerge.count;
    if (this.pendingMerge) {
      // The same turn carried on: the earlier words go first, under the same number.
      said = `${this.pendingMerge.text} ${text}`.replace(/\s+/g, " ").trim();
      turn = this.pendingMerge.turn;
      this.lastMergedTurn = { turn, count: this.pendingMerge.count };
      this.pendingMerge = null;
      const last = this.history[this.history.length - 1];
      if (last && last.role === "user") this.history.pop();
    } else {
      this.syncTurnCounterFloor();
      turn = ++this.turnCounter;
      this.lastMergedTurn = { turn: 0, count: 0 };
    }
    const lang = guessLanguage(said);
    if (lang !== "unknown") this.userLang = lang;
    this.send({ type: "user", turn, text: said, source });
    this.deps.host.record({ turn, role: "user", text: said, source, at: this.deps.scheduler.now() });

    const action = said === text && !previousFragment ? newAction : directLiveAction(said, personaName);
    if (action) {
      this.history.push({ role: "user", content: said });
      if (flight) flight.turn = turn;
      this.settleFlight(flight, "app-control");
      void this.applyLiveAction(action).then((result) => {
        if (this.closed || turn !== this.turnCounter || action === "stop_speaking") return;
        if (isCallTimer(action) || action === "confirm_hangup" || action === "keep_call" || !result.ok) {
          this.history.push({ role: "assistant", content: result.text });
          this.deps.host.record({ turn, role: "assistant", text: result.text, source, at: this.deps.scheduler.now() });
          this.sayDirect(result.text, false);
        }
        if (!result.ok) this.send({ type: "notice", level: "warn", text: result.text });
      });
      if (!this.closed && this.agent === "idle") this.send({ type: "state", state: this.muted ? "idle" : "listening" });
      return;
    }

    if (this.judge && source === "voice" && this.isPureStop(said)) {
      // "Stop" cut a reply off, and that is all it asked: the voice is silent and nothing is answered. Tasks that are running go on.
      this.stopInterruptAt = -Infinity;
      this.history.push({ role: "user", content: said });
      if (flight) {
        flight.turn = turn;
        flight.text = said;
      }
      this.settleFlight(flight, "stop-silenced");
      this.send({ type: "state", state: this.agent === "idle" ? "listening" : this.agent });
      return;
    }

    const pending = this.deps.host.pendingApproval?.() ?? null;
    if (pending?.inFlightMuse && this.reply && !this.reply.aborted) {
      const intent = parseUserAuthorizationIntent(said);
      if (intent !== null && this.deps.host.decideApproval) {
        if (intent === "allow" && source === "voice" && !this.echoCancelled) {
          this.send({
            type: "notice",
            level: "warn",
            text: "Echo cancellation is off on this microphone: click the button on the call card (or type) to approve.",
          });
          return;
        }
        this.history.push({ role: "user", content: said });
        void this.deps.host
          .decideApproval(pending.id, intent === "allow")
          .then((res) => {
            this.send({ type: "notice", level: res.ok ? "info" : "warn", text: res.message });
          })
          .catch((error) => {
            this.deps.log(`resolving live approval failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        return;
      }
      this.interruptReply("new turn over pending approval");
      this.cancelPendingReply();
    }

    const contextPromise = source === "voice" && prewarmed ? prewarmed.promise : null;
    if (flight) {
      flight.turn = turn;
      flight.text = said;
    }
    this.startReply(
      turn,
      said,
      source,
      trace ? Object.assign(new TurnTrace(turn), trace, { turn }) : null,
      contextPromise,
      candidateNote,
      flight,
    );
  }

  private newReply(turn: number, userText: string | null, source: Reply["source"], trace: TurnTrace | null): Reply {
    const utterance = ++this.utteranceCounter;
    const speech = new SpeechOut(utterance, turn, {
      tts: this.deps.engines.tts,
      scheduler: this.deps.scheduler,
      send: (m) => {
        if (m.type === "speaking") this.noteSpoken(m.text);
        this.send(m);
      },
      sendAudio: (b) => {
        if (!this.closed) this.deps.sendAudio(b);
      },
      voiceFor: (text) => this.voiceFor(text),
      aheadMs: this.cfg.aheadMs,
      onFirstAudio: () => this.onFirstAudio(reply),
      onAudioActive: (answer, firstSample) => {
        if (reply.trace && !reply.aborted) {
          if (answer) {
            reply.trace.firstAnswerAudio ??= this.deps.scheduler.now();
            reply.trace.firstAnswerSample ??= firstSample;
          } else reply.trace.firstFillerAudio ??= this.deps.scheduler.now();
        }
        if (!reply.aborted && this.reply === reply) this.setAgent("speaking");
      },
      onQueueDrained: () => {
        if (!reply.aborted && this.reply === reply && !reply.sentFirstToken && this.agent === "speaking") {
          this.setAgent("thinking");
        }
      },
      ...(this.playout
        ? { onPiece: (utterance: number, first: number, pcm: Int16Array) => this.playout?.add(utterance, first, first + pcm.length, int16Rms(pcm), this.deps.scheduler.now()) }
        : {}),
      log: (line) => this.deps.log(line),
    });
    const reply: Reply = {
      id: ++this.replyCounter,
      turn,
      userText,
      source,
      abort: new AbortController(),
      speech,
      chunker: new SpeechChunker(() => this.replyLang()),
      trace,
      full: "",
      startedAt: this.deps.scheduler.now(),
      aborted: false,
      fillerUsed: false,
      cancelFiller: null,
      cancelTrailingFlush: null,
      sentFirstToken: false,
      completedTools: [],
      flight: null,
      brainOpen: 0,
      brainStartedAt: null,
    };
    return reply;
  }

  private replyLang(): Lang {
    const forced = this.deps.host.persona().language;
    if (forced) {
      const lower = forced.toLowerCase();
      return lower.startsWith("pt") ? "pt" : lower.startsWith("es") ? "es" : "en";
    }
    return this.userLang;
  }

  private voiceFor(text: string): { voice: string; speed: number } {
    const guess = guessLanguage(text);
    const lang = guess !== "unknown" ? guess : this.langCode();
    const voice = pickVoice(this.deps.engines.tts.voices, lang, this.deps.host.persona().voice);
    return { voice: voice?.id ?? "", speed: paceForText(text, this.cfg.speed) };
  }

  private noteSpoken(text: string): void {
    const now = this.deps.scheduler.now();
    this.recentSpoken = [...this.recentSpoken.filter((s) => now - s.at < 10_000), { at: now, words: wordsOf(text) }];
  }

  private onFirstAudio(reply: Reply): void {
    if (reply.aborted || this.reply !== reply) return;
    reply.cancelFiller?.();
    this.setAgent("speaking");
    if (reply.trace) {
      reply.trace.firstAudio = this.deps.scheduler.now();
      this.send({ type: "metrics", metrics: reply.trace.snapshot() });
    }
  }

  private setAgent(activity: AgentActivity): void {
    if (this.agent === activity) return;
    this.agent = activity;
    this.enqueue(async () => {
      const t = this.nowMs();
      await this.handleEvents(this.taker.setAgent(t, activity), t);
    });
    this.send({ type: "state", state: activity === "idle" ? "listening" : activity });
  }

  private startReply(
    turn: number,
    text: string,
    source: "voice" | "text",
    trace: TurnTrace | null,
    prewarmedContext: Promise<string | null> | null = null,
    candidateNote: string | null = null,
    flight: FlightTurn | null = null,
  ): void {
    if (this.reply && !this.reply.aborted) {
      const prev = this.reply;
      prev.aborted = true;
      prev.cancelFiller?.();
      prev.cancelTrailingFlush?.();
      prev.cancelTrailingFlush = null;
      prev.abort.abort();
      prev.speech.abort();
      this.settleReplyFlight(prev, "replaced", "replaced-by-new-turn");
      this.reply = null;
    }
    const reply = this.newReply(turn, text, source, trace);
    reply.flight = flight;
    this.reply = reply;
    this.setAgent("thinking");
    reply.cancelFiller = this.deps.scheduler.after(this.cfg.fillerAfterMs, () => this.onFillerDue(reply));
    void this.runReply(reply, text, source, prewarmedContext, candidateNote).catch((error) => {
      this.deps.log(`a reply failed: ${error instanceof Error ? error.message : String(error)}`);
      this.failReply(reply);
    });
  }

  private onFillerDue(reply: Reply): void {
    if (this.reply !== reply || reply.aborted || reply.sentFirstToken || reply.fillerUsed || reply.speech.started) return;
    reply.fillerUsed = true;
    const phrase = thinkingPhrase(this.replyLang(), reply.turn);
    reply.speech.enqueue(phrase, { trackInLedger: false });
  }

  private failReply(reply: Reply): void {
    if (reply.aborted || this.reply !== reply) return;
    if (reply.flight) {
      reply.flight.fate = "failed";
      reply.flight.rules.push("brain-error");
    }
    const phrase = failedPhrase(this.replyLang());
    reply.full += `${reply.full === "" ? "" : " "}${phrase}`;
    reply.speech.enqueue(phrase);
  }

  private clearTrailingFlush(reply: Reply): void {
    reply.cancelTrailingFlush?.();
    reply.cancelTrailingFlush = null;
  }

  private async runReply(
    reply: Reply,
    text: string,
    source: "voice" | "text",
    prewarmedContext: Promise<string | null> | null = null,
    candidateNote: string | null = null,
  ): Promise<void> {
    const { brain, host, scheduler } = this.deps;
    try {
      let approvalOutcomeNote: string | null = null;
      const pending = host.pendingApproval?.() ?? null;
      if (pending && !pending.inFlightMuse && reply.turn > pending.createdTurn && host.decideApproval) {
        const intent = parseUserAuthorizationIntent(text);
        if (intent !== null) {
          if (intent === "allow" && source === "voice" && !this.echoCancelled) {
            this.send({
              type: "notice",
              level: "warn",
              text: "Echo cancellation is off on this microphone: click the button on the call card (or type) to approve.",
            });
            approvalOutcomeNote = `[Spoken approval for "${pending.title}" was not executed because browser echo cancellation is off on this microphone. Tell the user to click ${pending.allowLabel} on the call card (or type "go ahead") to approve it.]`;
          } else {
            const res = await host.decideApproval(pending.id, intent === "allow");
            if (reply.aborted) return;
            this.send({ type: "notice", level: res.ok ? "info" : "warn", text: res.message });
            approvalOutcomeNote = `[The user ${intent === "allow" ? "authorized" : "declined"} the pending request "${pending.title}". Outcome: ${res.message}]`;
          }
        }
      }
      const assignment = await host.assignNamed?.(text, reply.turn, undefined, source);
      if (reply.aborted) return;
      if (assignment) {
        if (assignment.tool) reply.completedTools.push(assignment.tool);
        return await this.sayWithoutModel(reply, text, assignment.text, null);
      }
      const talker = isTalkerBrain(brain.capabilities);
      const standalone = talker && !pending && !candidateNote && !approvalOutcomeNote && !this.abortedToolNotes.length && standaloneQuestion(text, this.history);
      if (!standalone && prewarmedContext) {
        await prewarmedContext.catch(() => null);
        if (reply.aborted) return;
      }
      const context = standalone ? null : await host.context(text, source);
      if (reply.aborted) return;
      if (reply.trace && host.wasLastContextCacheHit) {
        reply.trace.contextCacheHit = host.wasLastContextCacheHit();
      }
      // A model on this computer is routed first (see talker.ts): a few requests need no model to choose the tool, or to answer.
      const routed = talker ? await this.talkerTurn.prepare(text, host, this.replyLang(), { turn: reply.turn, signal: reply.abort.signal }) : null;
      if (reply.aborted) return;
      if (routed?.say) return await this.sayWithoutModel(reply, text, routed.say, routed.asked);
      reply.completedTools.push(...(routed?.ran ?? []));
      const priorToolNote =
        this.abortedToolNotes.length > 0
          ? `[Tool actions already completed earlier in this turn before the user continued speaking — do not repeat them: ${this.abortedToolNotes.splice(0).join("; ")}]`
          : null;
      // What moves (the time, the live state) goes in front of the person's words, so that the system text is the same on every turn.
      const availableTools = standalone ? [] : host.tools();
      const prompt = standalone ? { ...standalonePrefix(host.persona()), context: "" } : buildSystemPrompt(host.persona(), new Date(scheduler.now()), this.replyLang(), {
        compact: talker,
        liveControls: availableTools.some(t => t.name === "control_app"),
        hasHarness: availableTools.some(t => t.name === "read_thread"),
        codeSwitched: hasCodeSwitch(text),
        liveState: host.liveState?.() ?? null,
      });
      const fullContext = [approvalOutcomeNote, priorToolNote, candidateNote, context, prompt.context]
        .filter((part): part is string => Boolean(part && part.trim() !== ""))
        .join("\n\n");
      const base: ChatMessage[] = [
        { role: "system", content: prompt.system },
        ...(standalone ? [] : this.history.slice(-this.cfg.maxHistory)),
        { role: "user", content: fullContext !== "" ? `${fullContext}\n\n${text}` : text, rawUserText: text },
      ];
      this.history.push({ role: "user", content: text });
      const tools = selectToolsForTurn(text, availableTools, [...this.recentToolNames], {
        talker,
        prefixCache: brain.capabilities.prefixCache === true,
        hasHistory: this.history.length > 1,
      });
      const rounds: ChatMessage[] = [...(routed?.rounds ?? [])];
      const requestedControl = !discussesControl(text) && (refersToHangup(text) || /^(?:(?:could|can|would) you |please )*(?:click|press|tap|activate|select|set the .+ field|mute|unmute)\b/i.test(text));
      let round = 0;
      let failed = false;
      for (;;) {
        round++;
        const calls: ToolCall[] = [];
        const startedTools = new Map<string, { promise: Promise<ToolResult>; accounted: boolean }>();
        let roundText = "";
        if (reply.flight) reply.flight.runs++;
        reply.brainStartedAt ??= scheduler.now();
        if (reply.trace) reply.trace.modelRequest ??= reply.brainStartedAt;
        reply.brainOpen++;
        try {
          for await (const event of brain.stream({
            messages: [...base, ...rounds],
            tools: round > this.cfg.maxToolRounds ? [] : tools,
            signal: reply.abort.signal,
          })) {
            if (reply.aborted) return;
            if (requestedControl && event.type === "text") continue;
            this.onBrainEvent(reply, event, calls, startedTools, (t) => (roundText += t));
            if (event.type === "error") failed = true;
          }
        } finally {
          reply.brainOpen--;
        }
        this.clearTrailingFlush(reply);
        if (reply.aborted) return;
        const savedMs = this.deps.takeEarlySettleSavedMs?.() ?? null;
        if (savedMs !== null && reply.trace) {
          reply.trace.eotGateSavedMs = (reply.trace.eotGateSavedMs ?? 0) + savedMs;
        }
        if (failed) break;
        if (calls.length === 0) {
          if (requestedControl) {
            roundText = "I couldn’t confirm that app control.";
            reply.speech.enqueue(roundText);
          }
          reply.full += roundText;
          break;
        }
        reply.full += roundText;
        rounds.push({ role: "assistant", content: roundText, toolCalls: calls });
        for (const call of calls) {
          const started = startedTools.get(call.id);
          if (reply.aborted && !started) return;
          const result = await (started ? started.promise : host.runTool(call, { turn: reply.turn, signal: reply.abort.signal }));
          const summary = `${call.name} -> ${result.text.replace(/\s+/g, " ").trim().slice(0, 140)}`;
          if (reply.aborted) {
            if (!started || !started.accounted) {
              if (started) started.accounted = true;
              this.noteAbortedToolOutcome(summary);
            }
            return;
          }
          if (started) started.accounted = true;
          reply.completedTools.push(summary);
          if (call.name === "control_app" && requestedControl) {
            reply.full = result.text;
            reply.speech.enqueue(result.text);
            break;
          }
          if (result.narration && !reply.sentFirstToken) {
            reply.sentFirstToken = true;
            for (const piece of new SpeechChunker(() => this.replyLang()).push(result.narration + " ")) reply.speech.enqueue(piece);
            reply.full += `${result.narration} `;
          }
          rounds.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: result.text,
            ...(result.narration ? { spokenNarration: result.narration } : {}),
          });
        }
        if (requestedControl && calls.some(call => call.name === "control_app")) break;
      }
      this.clearTrailingFlush(reply);
      if (reply.aborted) return;
      if (failed) this.failReply(reply);
      for (const piece of reply.chunker.flush()) reply.speech.enqueue(piece);
      this.send({ type: "assistant", turn: reply.turn, text: reply.full.trim(), done: true });
      await reply.speech.finish();
      if (reply.aborted || this.reply !== reply) return;
      this.finishReply(reply);
    } finally {
      this.clearTrailingFlush(reply);
    }
  }

  /** An answer that needs no model (the question before a cancellation, or that it was done): said as a model's would be. */
  private async sayWithoutModel(reply: Reply, userText: string, phrase: string, asked: { id: string; title: string } | null): Promise<void> {
    this.history.push({ role: "user", content: userText });
    reply.sentFirstToken = true;
    reply.cancelFiller?.();
    if (reply.trace && reply.trace.firstToken === null) reply.trace.firstToken = this.deps.scheduler.now();
    reply.full += phrase;
    for (const piece of reply.chunker.push(`${phrase} `)) reply.speech.enqueue(piece);
    for (const piece of reply.chunker.flush()) reply.speech.enqueue(piece);
    this.send({ type: "assistant", turn: reply.turn, text: reply.full.trim(), done: true });
    await reply.speech.finish();
    // A question that was heard, even in part, waits for its answer; one that was cut off before a word of it was said does not.
    if (asked && reply.speech.started) this.talkerTurn.arm(asked);
    if (reply.aborted || this.reply !== reply) return;
    this.finishReply(reply);
  }

  private onBrainEvent(
    reply: Reply,
    event: BrainEvent,
    calls: ToolCall[],
    startedTools: Map<string, { promise: Promise<ToolResult>; accounted: boolean }>,
    addText: (t: string) => string,
  ): void {
    switch (event.type) {
      case "text": {
        if (!reply.sentFirstToken || !reply.trace?.firstToken) {
          if (reply.trace && reply.trace.firstToken === null) reply.trace.firstToken = this.deps.scheduler.now();
        }
        if (reply.flight && reply.flight.firstTokenMs === null && reply.brainStartedAt !== null) {
          reply.flight.firstTokenMs = Math.max(0, Math.round(this.deps.scheduler.now() - reply.brainStartedAt));
        }
        reply.sentFirstToken = true;
        reply.cancelFiller?.();
        const soFar = addText(event.delta);
        for (const piece of reply.chunker.push(event.delta)) reply.speech.enqueue(piece);
        this.clearTrailingFlush(reply);
        reply.cancelTrailingFlush = this.deps.scheduler.after(180, () => {
          reply.cancelTrailingFlush = null;
          if (reply.aborted || this.reply !== reply) return;
          for (const piece of reply.chunker.flushTrailingSentence()) reply.speech.enqueue(piece);
        });
        const currentText = (reply.full + soFar).trim();
        if (currentText.includes("?") && !this.assistantAskedQuestion) {
          this.updateQuestionState(currentText);
        }
        this.send({ type: "assistant", turn: reply.turn, text: currentText, done: false });
        break;
      }
      case "tool": {
        calls.push(event.call);
        this.recentToolNames.add(event.call.name);
        if (this.recentToolNames.size > 12) {
          const oldest = this.recentToolNames.values().next().value;
          if (oldest !== undefined) this.recentToolNames.delete(oldest);
        }
        const entry: { accounted: boolean; promise: Promise<ToolResult> } = {
          accounted: false,
          promise: this.judge
            ? this.holdForPerson(reply).then((go) => {
                if (go) return this.deps.host.runTool(event.call, { turn: reply.turn, signal: reply.abort.signal });
                entry.accounted = true; // never started: there is nothing to tell the next turn about
                return { ok: false, text: "" };
              })
            : this.deps.host.runTool(event.call, { turn: reply.turn, signal: reply.abort.signal }),
        };
        entry.promise.then(
          (res) => {
            if (reply.aborted && !entry.accounted) {
              entry.accounted = true;
              const summary = `${event.call.name} -> ${res.text.replace(/\s+/g, " ").trim().slice(0, 140)}`;
              this.noteAbortedToolOutcome(summary);
            }
          },
          () => undefined,
        );
        startedTools.set(event.call.id, entry);
        break;
      }
      case "error":
        this.deps.log(`the model failed: ${event.message}`);
        this.send({ type: "notice", level: "warn", text: event.message });
        break;
      case "notice":
        // Said on the card, and the answer goes on.
        this.deps.log(`the model said: ${event.text}`);
        this.send({ type: "notice", level: "warn", text: event.text });
        break;
      case "timing":
        if (reply.trace) {
          if (event.promptMs !== undefined) reply.trace.promptEvalMs = (reply.trace.promptEvalMs ?? 0) + event.promptMs;
          if (event.queueMs !== undefined) reply.trace.modelQueueMs = (reply.trace.modelQueueMs ?? 0) + event.queueMs;
          if (event.wakeMs !== undefined) reply.trace.modelWakeMs = (reply.trace.modelWakeMs ?? 0) + event.wakeMs;
        }
        break;
      case "usage":
      case "thought":
      case "done":
        break;
    }
  }

  private finishReply(reply: Reply): void {
    const text = reply.full.trim();
    if (text !== "") this.history.push({ role: "assistant", content: text });
    this.updateQuestionState(text);
    this.deps.host.record({ turn: reply.turn, role: "assistant", text, source: reply.source === "event" ? "event" : "voice", at: this.deps.scheduler.now() });
    if (reply.trace) {
      reply.trace.completed = this.deps.scheduler.now();
      this.send({ type: "metrics", metrics: reply.trace.snapshot() });
    }
    this.settleFlight(reply.flight, "answered", reply.trace);
    this.reply = null;
    this.setAgent("idle");
  }

  private noteAbortedToolOutcome(summary: string): void {
    const last = this.history[this.history.length - 1];
    if (last && last.role === "assistant" && last.content.includes("[the user interrupted")) {
      const markerIdx = last.content.indexOf("[the user interrupted");
      const prefix = last.content.slice(0, markerIdx);
      const suffix = last.content.slice(markerIdx);
      last.content = `${prefix}[completed before interruption: ${summary}] ${suffix}`;
      return;
    }
    this.abortedToolNotes.push(summary);
  }

  /** The reply is over before it was heard (the person spoke again), or is being replaced. */
  private cancelPendingReply(fate = "cancelled", rule = "cancelled-before-audio"): void {
    const r = this.reply;
    if (!r || r.speech.started) return;
    r.aborted = true;
    r.abort.abort();
    r.cancelFiller?.();
    this.clearTrailingFlush(r);
    r.speech.abort();
    if (r.completedTools.length > 0) this.abortedToolNotes.push(...r.completedTools);
    this.settleReplyFlight(r, fate, rule);
    this.reply = null;
    this.setAgent("idle");
  }

  /** The person has cut the assistant off: stop at once, and remember only what they heard. */
  private interruptReply(reason: string): void {
    const r = this.reply;
    if (!r) return;
    const wasSpeaking = r.speech.started;
    r.aborted = true;
    r.abort.abort();
    r.cancelFiller?.();
    this.clearTrailingFlush(r);
    const heard = r.speech.heard().text;
    r.speech.abort();
    this.playout?.clear();
    this.reply = null;
    const toolNote = r.completedTools.length > 0 ? `[completed before interruption: ${r.completedTools.join("; ")}] ` : "";
    if (wasSpeaking) {
      this.updateQuestionState(heard.trim() !== "" ? heard : r.full.trim());
      this.send({ type: "interrupted", utterance: r.speech.utterance, heard });
      if (heard.trim() !== "") this.history.push({ role: "assistant", content: `${heard.trim()} ${toolNote}[the user interrupted here]` });
      else this.history.push({ role: "assistant", content: `${toolNote}[the user interrupted before you said anything]` });
      this.deps.host.record({ turn: r.turn, role: "assistant", text: r.full.trim(), source: "voice", at: this.deps.scheduler.now(), heard, interrupted: true });
      if (r.trace) r.trace.bargeIn = true;
    } else if (r.completedTools.length > 0) {
      this.abortedToolNotes.push(...r.completedTools);
    }
    this.deps.log(`reply ${r.id} stopped: ${reason}${wasSpeaking ? `, heard "${heard.slice(0, 60)}"` : ""}`);
    this.settleReplyFlight(r, wasSpeaking ? "barge-in" : "cancelled", `${wasSpeaking ? "barge-in" : "interrupted-before-audio"}: ${reason}`);
    this.setAgent("idle");
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The flight recorder

  /** The record of a turn that has just ended, before anyone knows what becomes of it. */
  private openFlight(ev: Extract<TurnEvent, { type: "turn_end" }>, streamer: string | null, reread: string): FlightTurn {
    const flight = this.newFlight(ev.reason, reread, this.looseRules.splice(0));
    flight.silenceMs = Math.round(ev.silenceMs);
    flight.speechMs = Math.round(ev.speechMs);
    flight.streamer = streamer !== null && streamer.trim() !== "" && streamer.trim() !== reread ? streamer.trim() : null;
    flight.reread = reread;
    return flight;
  }

  private newFlight(endReason: string, text: string, rules: string[] = []): FlightTurn {
    return {
      turn: null,
      endReason,
      silenceMs: null,
      speechMs: null,
      streamer: null,
      reread: text,
      text,
      confidence: null,
      fate: null,
      rules,
      fragments: 1,
      runs: 0,
      cancelled: 0,
      firstTokenMs: null,
      settled: false,
    };
  }

  /** Writes the line for a turn, once, with what became of it. */
  private settleFlight(flight: FlightTurn | null, fate: string, trace: TurnTrace | null = null): void {
    if (!flight || flight.settled) return;
    flight.settled = true;
    const sink = this.deps.flight;
    if (!sink) return;
    try {
      sink({
        v: 1,
        at: this.deps.scheduler.now(),
        call: this.id,
        turn: flight.turn,
        endReason: flight.endReason,
        silenceMs: flight.silenceMs,
        speechMs: flight.speechMs,
        streamer: flight.streamer,
        reread: flight.reread,
        text: flight.text,
        confidence: flight.confidence,
        fate: flight.fate ?? fate,
        rules: flight.rules,
        fragments: flight.fragments,
        brain: { runs: flight.runs, cancelled: flight.cancelled, firstTokenMs: flight.firstTokenMs },
        firstAudioMs: trace ? trace.snapshot().firstAudioMs : null,
        ...(trace ? { timing: Object.fromEntries(Object.entries(trace.snapshot()).filter(([key, value]) => key.endsWith("Ms") && typeof value === "number")) } : {}),
      });
    } catch (error) {
      this.deps.log(`the flight recorder failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A reply that was stopped before it finished: its request to the brain, if it was still out, is counted as dropped. */
  private settleReplyFlight(r: Reply, fate: string, rule: string | null): void {
    const flight = r.flight;
    if (!flight || flight.settled) return;
    if (r.brainOpen > 0) flight.cancelled++;
    if (rule !== null) flight.rules.push(rule);
    this.settleFlight(flight, fate, r.trace);
  }

  /** A rule that fired with the turn it belongs to: the reply being said, or else the next turn that is read. */
  private noteRule(rule: string): void {
    const flight = this.reply?.flight ?? null;
    if (flight && !flight.settled) flight.rules.push(rule);
    else if (this.looseRules.length < 8) this.looseRules.push(rule);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Unprompted

  private onHostEvent(event: HostEvent): void {
    if (this.closed) return;
    const note = event.note !== undefined ? event.note : event.say;
    this.send({ type: "task", id: event.id, title: event.title, status: event.status, note });
    if (event.say) {
      const existing = this.pendingSay.findIndex((e) => e.id === event.id && e.kind === event.kind);
      if (existing >= 0) this.pendingSay.splice(existing, 1);
      this.pendingSay.push(event);
      if (this.pendingSay.length > 8) this.pendingSay.shift();
    }
  }

  private scheduleTick(): void {
    this.cancelTick = this.deps.scheduler.after(250, () => {
      if (this.closed) return;
      this.enqueue(async () => this.maybeSpeakPending());
      this.scheduleTick();
    });
  }

  private async maybeSpeakPending(): Promise<void> {
    if ((this.pendingSay.length === 0 && this.openingSay === null) || this.reply || this.held || this.agent !== "idle" || this.taker.inTurn || this.muted || this.micAutoPaused) return;
    if (this.taker.quietForMs(this.nowMs()) < this.cfg.proactiveQuietMs) return;
    // What was waiting when the call opened comes first; it is said once.
    if (this.openingSay !== null) {
      const text = this.openingSay;
      this.openingSay = null;
      this.sayDirect(text, true);
      return;
    }
    const event = this.pendingSay.shift() as HostEvent;
    this.sayDirect(event.say as string, true);
  }

  /** Says something that no model was asked for: a task's news, or that a turn could not be made out. */
  private sayDirect(text: string, remember: boolean): void {
    this.syncTurnCounterFloor();
    const reply = this.newReply(this.turnCounter, null, "event", null);
    this.reply = reply;
    reply.full = text;
    if (text.includes("?")) this.updateQuestionState(text);
    for (const piece of new SpeechChunker(() => this.replyLang()).push(`${text} `)) reply.speech.enqueue(piece);
    this.send({ type: "assistant", turn: reply.turn, text, done: true });
    void reply.speech.finish().then(() => {
      if (reply.aborted || this.reply !== reply) return;
      if (remember) {
        this.history.push({ role: "assistant", content: text });
        this.deps.host.record({ turn: reply.turn, role: "assistant", text, source: "event", at: this.deps.scheduler.now() });
      }
      this.updateQuestionState(text);
      this.reply = null;
      this.setAgent("idle");
    });
  }
}

export { PROTOCOL_VERSION };
