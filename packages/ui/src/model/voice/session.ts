import { ASSISTANT_TABS, type AssistantTab } from "../wantedTab.js";
import { initialCall, reduceServer, withTyped, type CallView } from "./callState.js";
import { PROTOCOL_VERSION, decodeAudioOut, encodeMicFrame, parseServerMessage, type CallMode, type ClientMessage, type NamedControl, type ScreenAction } from "./protocol.js";
import type { Player } from "./player.js";

/**
 * One call, as the page runs it: the socket to the server, the microphone that feeds it and the speakers that play what
 * comes back. The pieces that touch the machine (the socket, the microphone, the speakers) are handed in, so the whole
 * of this is tested with stand-ins. What the screen shows is `view`, a pure function of what the server said.
 */

/** The part of a WebSocket the call uses. */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** What the microphone is doing, as the browser reports it: heard, held muted by the system or the device, or gone. */
export type MicState = "live" | "muted" | "ended";

export interface MicHandle {
  stop(): void;
  /** The browser is cancelling the speakers' sound out of the microphone. */
  echoCancelled: boolean;
  /** What the browser calls the microphone in use, for the words said to the person. */
  label?: string;
  /** The system, or the device itself, holds the microphone muted: it hears nothing, whatever the person says. */
  muted?(): boolean;
  /** Told when that changes, and when the microphone is lost altogether (unplugged, or taken by another program). */
  watch?(listener: (state: MicState) => void): void;
}

export interface CallIO {
  /** The address of the call's socket, or null where there is none. */
  socketUrl(): string | null;
  prepareSocket?(): Promise<void> | void;
  openSocket(url: string): SocketLike;
  /** Starts the microphone; `onFrame` gets 32 ms of 16 kHz audio and how loud it was. Rejects when the person says no. */
  startMic(onFrame: (pcm: Int16Array, rms: number, peak?: number) => void): Promise<MicHandle>;
  createPlayer(sampleRate: number, onIdle?: (utterance: number, played: number) => void): Player;
  /** The player this makes can pause and resume the voice (`Player.pause`); the server is told so when the call opens. */
  readonly pausable?: boolean;
  /** Lets go of the audio machinery once the call is over. */
  dispose?(): void;
}

export interface CallOptions {
  mode: CallMode;
  lang: string | null;
  project: string | null;
  /** Ancilla thread ID currently open on screen, when known. */
  activeSessionId?: string | null;
  resume?: string | null;
  openTab?: (tab: AssistantTab) => void;
  operateControl?: (control: NamedControl) => boolean;
}

const OPEN = 1;
const MAX_BUFFERED = 1_000_000;
const REPORT_EVERY_MS = 100;
const MAX_RECONNECTS = 5;
const PRE_ROLL_FRAMES = 10;
const MAX_PRE_READY_VOICE_FRAMES = 150;
/**
 * Peak amplitude (of 32 768, ~0.008 float) above quiet room noise that marks genuine pre-ready speech onset so quiet room
 * ambience stays in `preRollFrames` without triggering an early flush or exhausting `MAX_PRE_READY_VOICE_FRAMES`.
 */
const PRE_READY_VOICE_PEAK = 262;
/** Trailing frames (~800 ms) retained after pre-ready speech so intra-sentence pauses remain contiguous. */
const PRE_READY_HANGOVER_FRAMES = 25;
/**
 * A frame whose loudest sample is this small (of 32 768) is digital silence: a room, even a quiet one, is louder than
 * that through any microphone, so a line this flat is a microphone that is muted, blocked or not the one being spoken into.
 */
const SILENT_PEAK = 2;
/** How many frames of 32 ms of it, in a row, are worth saying so: a little over six seconds. */
const SILENT_FRAMES = 190;

function framePeakInt16(pcm: Int16Array, reportedPeak?: number): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] as number;
    const size = v < 0 ? -v : v;
    if (size > peak) peak = size;
  }
  if (reportedPeak !== undefined && Number.isFinite(reportedPeak)) {
    const abs = Math.abs(reportedPeak);
    const scaled = abs <= 1 ? Math.round(abs * 32767) : Math.round(abs);
    if (scaled > peak) peak = scaled;
  }
  return peak;
}

function micMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "The microphone is blocked. Allow it for Ancilla in the browser or system settings, then start the call again. You can still type.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found. You can still type.";
  return "The microphone could not be opened. You can still type.";
}

const MIC_MUTED = "The microphone is muted (in the system's sound settings, or by a key or switch on the device), so Ancilla hears nothing. Unmute it and the call picks up by itself. You can still type.";
const MIC_ENDED = "The microphone stopped, which happens when it is unplugged or another program takes it. End the call and start it again. You can still type.";

function micSilent(label: string): string {
  const which = label === "" ? "" : ` (${label.length > 70 ? `${label.slice(0, 69)}…` : label})`;
  return `Ancilla is getting no sound at all from the microphone${which}. Check that it is not muted and is the one you speak into. You can still type.`;
}

const MIC_BAND_FREQS = [140, 240, 400, 680, 1150, 1950, 3300, 5600] as const;
const MIC_SAMPLE_RATE = 16_000;
const MIC_GOERTZEL_COEFFS = MIC_BAND_FREQS.map((freq) => 2 * Math.cos((2 * Math.PI * freq) / MIC_SAMPLE_RATE));

function computeMicSpectrum(pcm: Int16Array, out: number[]): void {
  const n = pcm.length;
  if (n === 0) {
    out.fill(0);
    return;
  }
  const invScale = 1 / (32768 * n * 0.25);
  for (let b = 0; b < MIC_GOERTZEL_COEFFS.length; b++) {
    const coeff = MIC_GOERTZEL_COEFFS[b]!;
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const s0 = (pcm[i] as number) + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
    const mag = Math.sqrt(Math.max(0, power)) * invScale;
    out[b] = Math.min(1, mag);
  }
}

export class CallSession {
  private state: CallView;
  private readonly listeners = new Set<() => void>();
  private socket: SocketLike | null = null;
  private mic: MicHandle | null = null;
  private player: Player | null = null;
  private reportTimer: ReturnType<typeof setInterval> | null = null;
  private closing = false;
  private socketEpoch = 0;
  private reconnects = 0;
  private sessionId: string | null = null;
  private micLevel = 0;
  private readonly micBands = new Array<number>(8).fill(0);
  private readonly combinedBands = new Array<number>(8).fill(0);
  private echoCancelled = false;
  private micSettled = false;
  private helloSent = false;
  private preRollFrames: Int16Array[] = [];
  private preReadyFrames: Int16Array[] = [];
  private preReadyHasVoice = false;
  private preReadyHangover = 0;
  /** Why the microphone could not be opened at all, in words for the person; null when it was. */
  private openProblem: string | null = null;
  private micState: MicState = "live";
  private micLabel = "";
  /** Frames in a row that were digital silence, and whether that has gone on long enough to say so. */
  private quiet = 0;
  private silent = false;
  private currentProject: string | null;
  private currentActiveSessionId: string | null | undefined;
  private lastContextKey: string | null = null;

  constructor(
    private readonly io: CallIO,
    private readonly options: CallOptions,
    private readonly clock: () => number = Date.now,
  ) {
    this.sessionId = options.resume ?? null;
    this.currentProject = options.project;
    this.currentActiveSessionId = options.activeSessionId;
    this.state = initialCall(options.mode);
  }

  get view(): CallView {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(next: CallView): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }

  /** How loud the person (from the microphone) and the assistant (from the speakers) are now, each 0 to 1. */
  levels(): { mic: number; voice: number } {
    return { mic: this.state.muted ? 0 : this.micLevel, voice: this.player?.level() ?? 0 };
  }

  /** Real-time mic and assistant speaker levels plus 8-band spectral energy, each 0 to 1. */
  spectrum(): { mic: number; voice: number; bands: readonly number[] } {
    const mic = this.state.muted ? 0 : this.micLevel;
    const pSpec = this.player?.spectrum?.();
    const voice = pSpec ? pSpec.voice : (this.player?.level() ?? 0);
    for (let i = 0; i < 8; i++) {
      const mb = mic > 0.002 ? (this.micBands[i] ?? 0) : 0;
      const vb = voice > 0.002 && pSpec ? (pSpec.bands[i] ?? 0) : 0;
      this.combinedBands[i] = Math.max(mb, vb);
    }
    return { mic, voice, bands: this.combinedBands };
  }

  // -------------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    const url = this.io.socketUrl();
    if (url === null) {
      this.set({ ...this.state, status: "failed", error: "This version of Ancilla has no voice." });
      return;
    }
    // Start the microphone and open the socket in parallel within the click gesture; `hello` waits until both settle.
    const micReady = this.io
      .startMic((pcm, rms, peak) => this.onMicFrame(pcm, rms, peak))
      .then(
        (mic) => {
          if (this.closing) {
            mic.stop();
            return false;
          }
          this.mic = mic;
          this.echoCancelled = mic.echoCancelled;
          this.micLabel = mic.label ?? "";
          mic.watch?.((state) => {
            this.micState = state;
            this.showMicProblem();
          });
          if (mic.muted?.()) this.micState = "muted";
          this.showMicProblem();
          return true;
        },
        (error: unknown) => {
          this.echoCancelled = false;
          this.openProblem = micMessage(error);
          this.showMicProblem();
          return false;
        },
      )
      .finally(() => {
        this.micSettled = true;
        this.maybeSendHello();
      });
    this.prepareAndOpen(url);
    await micReady;
  }

  /** The words for why the microphone is not being heard, or null when it is: what the call shows under its face. */
  private micWords(): string | null {
    if (this.openProblem !== null) return this.openProblem;
    if (this.micState === "ended") return MIC_ENDED;
    if (this.micState === "muted") return MIC_MUTED;
    return this.silent ? micSilent(this.micLabel) : null;
  }

  private showMicProblem(): void {
    const words = this.micWords();
    if (words !== this.state.micProblem) this.set({ ...this.state, micProblem: words });
  }

  /**
   * Counts the frames that are nothing but silence. A microphone the system holds muted is told by the browser, but a
   * driver, a privacy switch or a device that is not the one being spoken into may only deliver zeros, so what arrives is
   * watched as well. Counted only while the person has not muted it themselves, which is no problem.
   */
  private listenForSilence(peak: number): void {
    if (this.state.muted) {
      this.quiet = 0;
      if (this.silent) {
        this.silent = false;
        this.showMicProblem();
      }
      return;
    }
    if (peak <= SILENT_PEAK) {
      this.quiet += 1;
      if (this.quiet >= SILENT_FRAMES && !this.silent) {
        this.silent = true;
        this.showMicProblem();
      }
    } else {
      this.quiet = 0;
      if (this.silent) {
        this.silent = false;
        this.showMicProblem();
      }
    }
  }

  private maybeSendHello(): void {
    if (this.helloSent || !this.micSettled || this.closing) return;
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    this.helloSent = true;
    this.lastContextKey = null;
    this.sendMessage({
      type: "hello",
      v: PROTOCOL_VERSION,
      mode: this.state.mode,
      lang: this.options.lang,
      echoCancelled: this.echoCancelled,
      resume: this.sessionId,
      thread: null,
      project: this.currentProject,
      ...(this.currentActiveSessionId !== undefined ? { activeSessionId: this.currentActiveSessionId } : {}),
      // This page can silence the voice and keep its place; whether anything asks it to is a setting on the server.
      ...(this.options.openTab ? { appControls: true } : {}),
      ...(this.io.pausable ? { pause: true } : {}),
    });
  }

  private clearPreReady(): void {
    this.preRollFrames = [];
    this.preReadyFrames = [];
    this.preReadyHasVoice = false;
    this.preReadyHangover = 0;
  }

  private flushPreReady(): void {
    const socket = this.socket;
    const hadVoice = this.preReadyHasVoice;
    const frames = hadVoice && !this.state.muted ? [...this.preRollFrames, ...this.preReadyFrames] : [];
    this.clearPreReady();
    if (!socket || socket.readyState !== OPEN || frames.length === 0) return;
    for (const frame of frames) {
      if (socket.bufferedAmount > MAX_BUFFERED) break;
      socket.send(encodeMicFrame(frame));
    }
  }

  private prepareAndOpen(url: string): void {
    const epoch = ++this.socketEpoch;
    let prep: Promise<void> | void;
    try {
      prep = this.io.prepareSocket?.();
    } catch {
      prep = undefined;
    }
    if (prep && typeof (prep as Promise<void>).then === "function") {
      void (prep as Promise<void>).then(
        () => {
          if (!this.closing && this.socketEpoch === epoch) this.open(url);
        },
        () => {
          if (!this.closing && this.socketEpoch === epoch) this.open(url);
        },
      );
      return;
    }
    this.open(url);
  }

  private open(url: string): void {
    this.helloSent = false;
    this.lastContextKey = null;
    const socket = this.io.openSocket(url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      this.maybeSendHello();
    };
    socket.onmessage = (event) => this.onData(event.data);
    socket.onerror = () => undefined;
    socket.onclose = (event) => this.onSocketClosed(event.code, event.reason);
    if (socket.readyState === OPEN) this.maybeSendHello();
  }

  private onData(data: unknown): void {
    if (this.closing) return;
    if (typeof data === "string") {
      const message = parseServerMessage(data);
      if (!message) return;
      this.onMessage(message);
      return;
    }
    if (data instanceof ArrayBuffer) {
      const chunk = decodeAudioOut(data);
      if (chunk && this.player) this.player.enqueue(chunk.utterance, chunk.pcm);
    }
  }

  private onMessage(message: Parameters<typeof reduceServer>[1]): void {
    switch (message.type) {
      case "ready":
        if (message.session) this.sessionId = message.session;
        this.player?.close();
        this.player = this.io.createPlayer(message.sampleRate, (utterance, played) => {
          if (utterance > 0) this.sendMessage({ type: "playback", utterance, samples: played });
        });
        this.reconnects = 0;
        this.startReports();
        break;
      case "interrupted": {
        const stopped = this.player?.stop();
        if (stopped && stopped.utterance === message.utterance) this.sendMessage({ type: "playback", utterance: stopped.utterance, samples: stopped.played });
        break;
      }
      case "duck":
        this.player?.duck(message.on);
        break;
      case "pause": {
        // Only sent when the server's pilot is on and this page said it could: the voice stops, and the exact place goes back.
        const paused = this.player?.pause?.(message.leaseMs);
        if (paused && paused.utterance === message.utterance) this.sendMessage({ type: "playback", utterance: paused.utterance, samples: paused.played });
        break;
      }
      case "resume":
        if (message.drop === true) {
          // The reply the voice was held for is over: what is held is thrown away, and the place it stopped at goes back.
          const stopped = this.player?.stop();
          if (stopped && stopped.utterance === message.utterance) this.sendMessage({ type: "playback", utterance: stopped.utterance, samples: stopped.played });
        } else {
          this.player?.resume?.();
        }
        break;
      case "app_control": {
        let ok = false;
        try {
          ok = this.applyScreenAction(message.action);
        } catch {
          ok = false;
        }
        this.sendMessage({ type: "app_control_result", id: message.id, ok });
        return;
      }
      case "ended":
        this.finish(message.reason, false);
        return;
      default:
        break;
    }
    this.set(reduceServer(this.state, message, this.clock()));
    if (message.type === "ready") {
      this.flushPreReady();
    }
  }

  /** Tells the server how much of the reply has been played, so that it paces itself and knows what was heard. */
  private startReports(): void {
    if (this.reportTimer) clearInterval(this.reportTimer);
    this.reportTimer = setInterval(() => {
      const player = this.player;
      if (!player) return;
      const utterance = player.current();
      if (utterance > 0) this.sendMessage({ type: "playback", utterance, samples: player.played(utterance) });
    }, REPORT_EVERY_MS);
  }

  private onMicFrame(pcm: Int16Array, rms: number, reportedPeak?: number): void {
    const peak = framePeakInt16(pcm, reportedPeak);
    this.micLevel = Math.min(1, rms * 6);
    if (!this.state.muted && !this.closing && this.micLevel > 0.004) {
      computeMicSpectrum(pcm, this.micBands);
    } else {
      this.micBands.fill(0);
    }
    this.listenForSilence(peak);
    if (this.closing || this.state.muted || this.state.micPaused) return;
    if (this.state.status !== "ready") {
      const copy = pcm.slice();
      const voiced = peak > PRE_READY_VOICE_PEAK;
      if (!this.preReadyHasVoice) {
        if (voiced) {
          this.preReadyHasVoice = true;
          this.preReadyHangover = PRE_READY_HANGOVER_FRAMES;
          this.preReadyFrames.push(copy);
        } else {
          this.preRollFrames.push(copy);
          if (this.preRollFrames.length > PRE_ROLL_FRAMES) this.preRollFrames.shift();
        }
      } else if (voiced) {
        this.preReadyHangover = PRE_READY_HANGOVER_FRAMES;
        if (this.preReadyFrames.length < MAX_PRE_READY_VOICE_FRAMES) {
          this.preReadyFrames.push(copy);
        }
      } else if (this.preReadyHangover > 0) {
        this.preReadyHangover -= 1;
        if (this.preReadyFrames.length < MAX_PRE_READY_VOICE_FRAMES) {
          this.preReadyFrames.push(copy);
        }
      }
      return;
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED) return;
    socket.send(encodeMicFrame(pcm));
  }

  private onSocketClosed(code: number, reason: string): void {
    if (this.closing) return;
    this.helloSent = false;
    this.lastContextKey = null;
    if (this.reportTimer) {
      clearInterval(this.reportTimer);
      this.reportTimer = null;
    }
    this.player?.stop();
    if (this.state.status === "ended" || this.state.status === "failed") {
      this.closing = true;
      this.releaseMachine();
      return;
    }
    // A dropped connection (not one the call ended) is retried with exponential backoff, resuming the active conversation on the server.
    if ((this.state.status === "ready" || (this.state.status === "connecting" && this.reconnects > 0)) && code !== 1000 && this.reconnects < MAX_RECONNECTS) {
      this.reconnects += 1;
      this.set({ ...this.state, status: "connecting", notice: { level: "warn", text: "Connection lost. Reconnecting…" } });
      const url = this.io.socketUrl();
      if (url) {
        const backoffMs = Math.min(8_000, 600 * 2 ** (this.reconnects - 1));
        setTimeout(() => {
          if (!this.closing) this.prepareAndOpen(url);
        }, backoffMs);
        return;
      }
    }
    this.closing = true;
    this.set({ ...this.state, status: this.state.status === "ready" || this.state.status === "connecting" ? "failed" : this.state.status, error: this.state.error ?? (reason || "The connection to Ancilla was lost.") });
    this.releaseMachine();
  }

  private releaseMachine(): void {
    this.micLevel = 0;
    this.micBands.fill(0);
    this.combinedBands.fill(0);
    this.clearPreReady();
    this.mic?.stop();
    this.mic = null;
    this.player?.close();
    this.player = null;
    this.io.dispose?.();
  }

  private sendMessage(message: ClientMessage): void {
    const socket = this.socket;
    if (socket && socket.readyState === OPEN) socket.send(JSON.stringify(message));
  }

  // -------------------------------------------------------------------------------------------------------------------
  // What the person does

  /** Syncs the UI's currently focused thread/project to the live voice session as the user navigates. */
  updateContext(ctx: { sessionId: string | null; project?: string | null; route?: string | null }): void {
    this.currentActiveSessionId = ctx.sessionId;
    if (ctx.project !== undefined) this.currentProject = ctx.project;
    const effectiveProject = ctx.project !== undefined ? ctx.project : this.currentProject;
    const key = JSON.stringify([ctx.sessionId, effectiveProject ?? null, ctx.route ?? null]);
    if (key === this.lastContextKey) return;
    if (!this.helloSent || this.closing || !this.socket || this.socket.readyState !== OPEN) return;
    this.lastContextKey = key;
    this.sendMessage({
      type: "context",
      sessionId: ctx.sessionId,
      ...(ctx.project !== undefined ? { project: ctx.project } : {}),
      ...(ctx.route !== undefined ? { route: ctx.route } : {}),
    });
  }

  sendText(text: string): void {
    const trimmed = text.trim();
    if (trimmed === "" || this.state.status !== "ready") return;
    // Typing over the assistant's voice cuts it off, as speaking would.
    const stopped = this.player?.stop();
    if (stopped && stopped.utterance > 0) this.sendMessage({ type: "interrupt", utterance: stopped.utterance, samples: stopped.played });
    this.sendMessage({ type: "text", text: trimmed });
    this.set(withTyped(this.state, trimmed));
  }

  private applyScreenAction(action: ScreenAction): boolean {
    if (this.state.status !== "ready") return false;
    if (typeof action === "object") return this.options.operateControl?.(action) === true;
    switch (action) {
      case "mute_microphone":
      case "unmute_microphone":
        this.setMuted(action === "mute_microphone");
        return true;
      case "push_to_talk":
      case "hands_free":
        this.setMode(action === "push_to_talk" ? "push-to-talk" : "hands-free");
        return true;
      default: {
        const tab = ASSISTANT_TABS.find(name => action === "open_" + name);
        if (!tab || !this.options.openTab) return false;
        this.options.openTab(tab);
        return true;
      }
    }
  }

  setMuted(on: boolean): void {
    if (on === this.state.muted) return;
    if (on) {
      this.clearPreReady();
      this.micBands.fill(0);
    }
    this.set({ ...this.state, muted: on, talking: false, ...(on ? {} : { micPaused: false, micPausedReason: null }) });
    this.sendMessage({ type: "mute", on });
  }

  /** Resumes hands-free listening after continuous background audio paused capture. */
  resumeMic(): void {
    if (this.state.status !== "ready") return;
    this.set({ ...this.state, micPaused: false, micPausedReason: null });
    this.sendMessage({ type: "resume_mic" });
  }

  setMode(mode: CallMode): void {
    if (mode === this.state.mode) return;
    this.set({ ...this.state, mode, talking: false });
    this.sendMessage({ type: "mode", mode });
  }

  /** Push to talk: the button is down or up. */
  talk(down: boolean): void {
    if (this.state.mode !== "push-to-talk" || this.state.muted || this.state.talking === down) return;
    if (down) {
      const stopped = this.player?.stop();
      if (stopped && stopped.utterance > 0) this.sendMessage({ type: "interrupt", utterance: stopped.utterance, samples: stopped.played });
    }
    this.set({ ...this.state, talking: down });
    this.sendMessage({ type: "ptt", down });
  }

  /** Cuts the assistant off, as a button. */
  interrupt(): void {
    const stopped = this.player?.stop();
    if (stopped && stopped.utterance > 0) this.sendMessage({ type: "interrupt", utterance: stopped.utterance, samples: stopped.played });
  }

  /** Allows or denies a pending launch, write, or thread action shown on the call card. */
  decide(id: string, allow: boolean): void {
    if (!id || this.state.status !== "ready") return;
    this.sendMessage({ type: "decide", id, allow });
    if (this.state.approval?.id === id) {
      this.set({ ...this.state, approval: null });
    }
  }

  end(): void {
    this.finish("You ended the call.", true);
  }

  private finish(reason: string, notifyServer: boolean): void {
    if (this.closing) return;
    this.closing = true;
    if (notifyServer) this.sendMessage({ type: "end" });
    if (this.reportTimer) {
      clearInterval(this.reportTimer);
      this.reportTimer = null;
    }
    this.releaseMachine();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, "the person hung up");
      } catch {
        /* already closed */
      }
    }
    this.set(reduceServer(this.state, { type: "ended", reason }, this.clock()));
  }
}
