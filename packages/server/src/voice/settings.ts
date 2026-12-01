import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isProviderId } from "@ancilla/daemon";
import { ValidationError } from "../assistant/profile.js";
import { decryptSecretPayload, encryptSecretPayload, normalizeMasterKey } from "../connectors/secrets.js";

/**
 * How the voice is set up: which model answers, which voice speaks, how the call listens. Kept in one small file in the
 * data folder. A key for a hosted model is kept apart, in a file only the user can read, and is never sent back to the
 * page: the settings it gets say whether a key is set, not what it is.
 */

export type CallModeSetting = "hands-free" | "push-to-talk";

export type BrainSetting =
  /** Follows whichever provider, account, and model are configured on the Assistant profile. */
  | { kind: "assistant" }
  /**
   * Muse, through a thread: works with a Muse subscription and no key, at the speed of a Muse turn. `model` is the Muse model
   * a new thread starts on and a thread of the conversation is put on; null leaves it to Muse's own choice.
   */
  | { kind: "muse"; model: string | null; accountId?: string | null }
  /**
   * Any configured subscription CLI (`codex`, `claude`, `gemini`, `copilot`, `kimi`, `qwen`, `opencode`, `acp:...`) or saved `api`
   * provider profile in Settings → Providers, independent of chat thread defaults.
   */
  | { kind: "provider"; providerId: string; accountId: string | null; model: string | null }
  /** Any server that speaks the OpenAI chat protocol: a hosted model with a key, or one running on this machine. */
  | { kind: "openai"; baseUrl: string; model: string; local: boolean; label: string | null; apiKeyEnv: string | null }
  /** Any server that speaks the Messages API (`/v1/messages`): Anthropic, or a compatible server. */
  | { kind: "anthropic"; baseUrl: string; model: string; local: boolean; label: string | null; apiKeyEnv: string | null }
  /** Google Gemini / Generative Language API (`/v1beta/models/...:streamGenerateContent`). */
  | { kind: "google"; baseUrl: string; model: string; local: boolean; label: string | null; apiKeyEnv: string | null }
  /** No model: the call can be opened to be set up, and says so. */
  | { kind: "none" };

export type SpeechSetting =
  /** Native sherpa-onnx pack on this machine (Silero VAD + Nemotron/Parakeet ASR + Supertonic TTS). */
  | { kind: "local" }
  /** Zero-download HTTP speech endpoints (`/audio/transcriptions` + `/audio/speech`, local or hosted). */
  | { kind: "http"; baseUrl: string; sttModel: string; ttsModel: string; local: boolean; apiKeyEnv: string | null };

export interface VoiceSettings {
  mode: CallModeSetting;
  /** An engine voice (such as "en:F2" or "en:nova"), or null to pick one that speaks the language being spoken. */
  voice: string | null;
  speed: number;
  /** Read each turn again with the accurate model when it is installed. */
  refine: boolean;
  /** Denoising steps of the voice: fewer is quicker and rougher (measured: 3 hears back at 7% error, 4 at 2%, 5 at 1.7%). */
  ttsSteps: number;
  brain: BrainSetting;
  speech: SpeechSetting;
  /** The assistant may say something unprompted, in a lull, when a task needs the person or finishes. */
  proactive: boolean;
  /**
   * Pilot: speaking over the assistant pauses its voice at once, and what is said decides whether it stops or goes on
   * (a stop word silences it, a sound of listening or its own echo does not). Off by default; off, nothing changes.
   */
  interruptPilot: boolean;
  /** How many days a conversation is kept; null keeps them until they are deleted. */
  keepDays: number | null;
  /** Where the downloaded engines and models are, when not in the data folder. */
  runtimeDir: string | null;
  modelsDir: string | null;
  /** The folder a spoken task is started in, when the call was not opened from a project. */
  defaultProject: string | null;
  automaticTaskWorkers?: Record<string, string>;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  mode: "hands-free",
  voice: null,
  speed: 1,
  refine: true,
  ttsSteps: 4,
  brain: { kind: "muse", model: null },
  speech: { kind: "local" },
  proactive: true,
  interruptPilot: false,
  keepDays: null,
  runtimeDir: null,
  modelsDir: null,
  defaultProject: null,
};

export const VOICE_SETTINGS_FILE = "voice.json";
export const VOICE_SECRETS_FILE = "voice-secrets.json";

/** A file as text, without the byte-order mark that some Windows editors and tools put in front of it, which JSON does not allow. */
function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/^﻿/, "");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function number(value: unknown, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new ValidationError(field, `${field} must be a number from ${min} to ${max}`);
  return value;
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length > max) throw new ValidationError(field, `${field} must be text of at most ${max} characters`);
  return value;
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  return text(value, field, max);
}

/** Model id shape accepted across Muse, Codex, Claude (`fable[1m]`), OpenRouter (`openai/gpt-5.4`) and Ollama (`llama3.2:3b`). */
const VOICE_MODEL_ID = /^[A-Za-z0-9][\w.:/\-[\]]*$/;
const ACCOUNT_ID_SHAPE = /^[A-Za-z0-9._:-]{1,120}$/;

function optionalModelId(value: unknown, field = "brain.model", max = 200): string | null {
  const id = optionalText(value, field, max)?.trim() ?? "";
  if (id === "") return null;
  if (!VOICE_MODEL_ID.test(id)) throw new ValidationError(field, `${field} must start with a letter or digit and contain only letters, digits and . _ : / - [ ]`);
  return id;
}

function optionalAccountId(value: unknown, field = "brain.accountId"): string | null {
  const id = optionalText(value, field, 120)?.trim() ?? "";
  if (id === "") return null;
  if (!ACCOUNT_ID_SHAPE.test(id)) throw new ValidationError(field, `${field} is not a valid account id`);
  return id;
}

/** `current` is the brain that is set now, for a change that says nothing about a model and must not undo the one chosen. */
function parseBrain(value: unknown, current: BrainSetting | null = null): BrainSetting {
  if (!isObject(value)) throw new ValidationError("brain", "brain must be an object");
  if (value["kind"] === "assistant") return { kind: "assistant" };
  if (value["kind"] === "muse") {
    const accountId = "accountId" in value
      ? optionalAccountId(value["accountId"])
      : current?.kind === "muse"
        ? (current.accountId ?? null)
        : null;
    const model = "model" in value
      ? optionalModelId(value["model"], "brain.model", 100)
      : current?.kind === "muse"
        ? current.model
        : null;
    return accountId ? { kind: "muse", model, accountId } : { kind: "muse", model };
  }
  if (value["kind"] === "provider") {
    const rawProvider = optionalText(value["providerId"], "brain.providerId", 80)?.trim() ?? "";
    if (!isProviderId(rawProvider)) throw new ValidationError("brain.providerId", "brain.providerId must be a supported provider id");
    const sameCurrent = current?.kind === "provider" && current.providerId === rawProvider ? current : null;
    const accountId = "accountId" in value ? optionalAccountId(value["accountId"]) : (sameCurrent?.accountId ?? null);
    const model = "model" in value ? optionalModelId(value["model"], "brain.model", 200) : (sameCurrent?.model ?? null);
    return { kind: "provider", providerId: rawProvider, accountId, model };
  }
  if (value["kind"] === "none") return { kind: "none" };
  if (value["kind"] === "openai" || value["kind"] === "anthropic" || value["kind"] === "google") {
    const kind = value["kind"];
    const rawBase =
      value["baseUrl"] === undefined && kind === "anthropic"
        ? "https://api.anthropic.com/v1"
        : value["baseUrl"] === undefined && kind === "google"
          ? "https://generativelanguage.googleapis.com/v1beta"
          : value["baseUrl"];
    const baseUrl = text(rawBase, "brain.baseUrl", 300).trim();
    if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) throw new ValidationError("brain.baseUrl", "brain.baseUrl must be an http or https address");
    const model = text(value["model"], "brain.model", 200).trim();
    if (model === "") throw new ValidationError("brain.model", "brain.model must name a model");
    const apiKeyEnv = optionalText(value["apiKeyEnv"], "brain.apiKeyEnv", 100);
    if (apiKeyEnv !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new ValidationError("brain.apiKeyEnv", "brain.apiKeyEnv must be the name of an environment variable");
    return { kind, baseUrl, model, local: value["local"] === true, label: optionalText(value["label"], "brain.label", 80), apiKeyEnv };
  }
  throw new ValidationError("brain.kind", "brain.kind must be assistant, muse, provider, openai, anthropic, google or none");
}

function parseSpeech(value: unknown): SpeechSetting {
  if (!isObject(value)) throw new ValidationError("speech", "speech must be an object");
  if (value["kind"] === "local") return { kind: "local" };
  if (value["kind"] === "http") {
    const baseUrl = text(value["baseUrl"], "speech.baseUrl", 300).trim();
    if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) throw new ValidationError("speech.baseUrl", "speech.baseUrl must be an http or https address");
    const sttModel = text(value["sttModel"], "speech.sttModel", 200).trim();
    if (sttModel === "") throw new ValidationError("speech.sttModel", "speech.sttModel must name a speech-to-text model");
    const ttsModel = text(value["ttsModel"], "speech.ttsModel", 200).trim();
    if (ttsModel === "") throw new ValidationError("speech.ttsModel", "speech.ttsModel must name a text-to-speech model");
    const apiKeyEnv = optionalText(value["apiKeyEnv"], "speech.apiKeyEnv", 100);
    if (apiKeyEnv !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
      throw new ValidationError("speech.apiKeyEnv", "speech.apiKeyEnv must be the name of an environment variable");
    }
    return { kind: "http", baseUrl, sttModel, ttsModel, local: value["local"] === true, apiKeyEnv };
  }
  throw new ValidationError("speech.kind", "speech.kind must be local or http");
}

/** Reads settings from untrusted text (a file, or a patch from the page): a field that is not valid is an error, one that is missing keeps its value. */
export function applySettingsPatch(current: VoiceSettings, raw: unknown): VoiceSettings {
  if (!isObject(raw)) throw new ValidationError("settings", "settings must be an object");
  const known = ["mode", "voice", "speed", "refine", "ttsSteps", "brain", "speech", "proactive", "interruptPilot", "keepDays", "runtimeDir", "modelsDir", "defaultProject", "automaticTaskWorkers", "apiKey", "speechKey"];
  for (const key of Object.keys(raw)) if (!known.includes(key)) throw new ValidationError(key, `unknown setting ${key}`);
  const next: VoiceSettings = { ...current };
  if ("mode" in raw) {
    if (raw["mode"] !== "hands-free" && raw["mode"] !== "push-to-talk") throw new ValidationError("mode", "mode must be hands-free or push-to-talk");
    next.mode = raw["mode"];
  }
  if ("voice" in raw) {
    const voice = optionalText(raw["voice"], "voice", 40);
    if (voice !== null && !/^[a-z]{2}:[A-Za-z0-9_-]{1,24}$/.test(voice)) throw new ValidationError("voice", "voice must look like en:F2 or en:nova");
    next.voice = voice;
  }
  if ("speed" in raw) next.speed = number(raw["speed"], "speed", 0.6, 1.6, current.speed);
  if ("refine" in raw) next.refine = raw["refine"] === true;
  // Two steps is fast and unintelligible (half the words are lost when the speech is read back), so three is the least.
  if ("ttsSteps" in raw) next.ttsSteps = Math.round(number(raw["ttsSteps"], "ttsSteps", 3, 8, current.ttsSteps));
  if ("brain" in raw) next.brain = parseBrain(raw["brain"], current.brain);
  if ("speech" in raw) next.speech = parseSpeech(raw["speech"]);
  if ("proactive" in raw) next.proactive = raw["proactive"] === true;
  if ("interruptPilot" in raw) next.interruptPilot = raw["interruptPilot"] === true;
  if ("keepDays" in raw) next.keepDays = raw["keepDays"] === null ? null : Math.round(number(raw["keepDays"], "keepDays", 1, 3650, 30));
  if ("runtimeDir" in raw) next.runtimeDir = optionalText(raw["runtimeDir"], "runtimeDir", 500);
  if ("modelsDir" in raw) next.modelsDir = optionalText(raw["modelsDir"], "modelsDir", 500);
  if ("automaticTaskWorkers" in raw) {
    const prefs = raw["automaticTaskWorkers"];
    if (!isObject(prefs)) throw new ValidationError("automaticTaskWorkers", "Expected a map of task categories to local model names.");
    const entries = Object.entries(prefs);
    if (entries.some(([key, id]) => !["code", "documents", "tools"].includes(key) || typeof id !== "string" || !id.trim() || id.length > 160)) {
      throw new ValidationError("automaticTaskWorkers", "Each task category needs a configured local model name.");
    }
    next.automaticTaskWorkers = Object.fromEntries(entries) as Record<string, string>;
  }
  if ("defaultProject" in raw) next.defaultProject = optionalText(raw["defaultProject"], "defaultProject", 500);
  return next;
}

/** The settings as the page may see them. */
export interface VoiceSettingsView extends VoiceSettings {
  /** A key is set for the model in `brain`. */
  hasKey: boolean;
  /** A key is set (or shared with `brain`) for the HTTP speech server in `speech`. */
  hasSpeechKey: boolean;
}

export class VoiceSettingsStore {
  private settings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS };
  private secrets: Record<string, string> = {};
  private loadedFromDiskAt: number | null = null;
  private updatedAtRuntime = false;
  private readonly masterKey: Buffer | null;

  constructor(
    private readonly dir: string | null,
    private readonly log: (line: string) => void = () => undefined,
    masterKey?: Buffer | Uint8Array | null,
  ) {
    this.masterKey = normalizeMasterKey(masterKey);
    this.load();
  }

  private pathOf(file: string): string | null {
    return this.dir === null || this.dir === ":memory:" ? null : join(this.dir, file);
  }

  private load(): void {
    const settingsPath = this.pathOf(VOICE_SETTINGS_FILE);
    if (settingsPath && existsSync(settingsPath)) {
      try {
        const raw = JSON.parse(readText(settingsPath)) as unknown;
        if (isObject(raw)) {
          this.settings = applySettingsPatch({ ...DEFAULT_VOICE_SETTINGS }, { ...raw, apiKey: undefined, speechKey: undefined });
          this.loadedFromDiskAt = statSync(settingsPath).mtimeMs;
        }
      } catch (error) {
        this.log(`voice: the settings file could not be read, so the defaults are used: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const secretsPath = this.pathOf(VOICE_SECRETS_FILE);
    if (secretsPath && existsSync(secretsPath)) {
      try {
        const { plaintext, migrated } = decryptSecretPayload(readText(secretsPath), this.masterKey);
        const raw = JSON.parse(plaintext) as unknown;
        if (isObject(raw)) for (const [key, value] of Object.entries(raw)) if (typeof value === "string") this.secrets[key] = value;
        if (migrated) this.writeSecrets();
      } catch {
        this.log("voice: the keys file could not be read, so no key is set");
      }
    }
  }

  get(): VoiceSettings {
    return this.settings;
  }

  diskSnapshotAge(): { loadedFromDiskAt: number | null; updatedAtRuntime: boolean } {
    return { loadedFromDiskAt: this.loadedFromDiskAt, updatedAtRuntime: this.updatedAtRuntime };
  }

  /** What identifies a model for its key: the same address and model name share one. */
  private keyOf(brain: BrainSetting): string | null {
    if (brain.kind === "openai") return `${brain.baseUrl.replace(/\/+$/, "")}|${brain.model}`;
    if (brain.kind === "anthropic") return `anthropic:${brain.baseUrl.replace(/\/+$/, "")}|${brain.model}`;
    if (brain.kind === "google") return `google:${brain.baseUrl.replace(/\/+$/, "")}|${brain.model}`;
    return null;
  }

  private speechKeyOf(speech: SpeechSetting): string | null {
    return speech.kind === "http" ? `speech:${speech.baseUrl.replace(/\/+$/, "")}` : null;
  }

  /** The key for the model in use: the one saved, or the one in the environment variable the settings name. */
  keyFor(brain: BrainSetting): string | null {
    if (brain.kind !== "openai" && brain.kind !== "anthropic" && brain.kind !== "google") return null;
    const saved = this.secrets[this.keyOf(brain) as string];
    if (saved) return saved;
    if (brain.apiKeyEnv) {
      const fromEnv = process.env[brain.apiKeyEnv];
      if (fromEnv) return fromEnv;
    }
    return null;
  }

  /** The key for an HTTP speech server: its own saved key, its environment variable, or the brain's key when at the same address. */
  speechKeyFor(speech: SpeechSetting = this.settings.speech, brain: BrainSetting = this.settings.brain): string | null {
    if (speech.kind !== "http") return null;
    const saved = this.secrets[this.speechKeyOf(speech) as string];
    if (saved) return saved;
    if (speech.apiKeyEnv) {
      const fromEnv = process.env[speech.apiKeyEnv];
      if (fromEnv) return fromEnv;
    }
    if (brain.kind === "openai" && brain.baseUrl.replace(/\/+$/, "") === speech.baseUrl.replace(/\/+$/, "")) {
      return this.keyFor(brain);
    }
    return null;
  }

  view(): VoiceSettingsView {
    return {
      ...this.settings,
      hasKey: this.keyFor(this.settings.brain) !== null,
      hasSpeechKey: this.speechKeyFor(this.settings.speech, this.settings.brain) !== null,
    };
  }

  /**
   * Applies a change from the page. A key in it is saved apart and not kept in the settings. The folders the engines are
   * loaded from are not the page's to set: the server loads native code from them, so they are changed in the file.
   */
  update(patch: unknown): VoiceSettingsView {
    if (isObject(patch) && ("runtimeDir" in patch || "modelsDir" in patch)) {
      throw new ValidationError("runtimeDir", "the folders of the voice engines are set in voice.json, not from the page");
    }
    const next = applySettingsPatch(this.settings, patch);
    const key = isObject(patch) ? patch["apiKey"] : undefined;
    if (key !== undefined && key !== null && typeof key !== "string") throw new ValidationError("apiKey", "apiKey must be text");
    const speechKey = isObject(patch) ? patch["speechKey"] : undefined;
    if (speechKey !== undefined && speechKey !== null && typeof speechKey !== "string") throw new ValidationError("speechKey", "speechKey must be text");
    this.settings = next;
    this.updatedAtRuntime = true;
    let dirtySecrets = false;
    if (typeof key === "string") {
      const id = this.keyOf(next.brain);
      if (id === null) throw new ValidationError("apiKey", "this model takes no key");
      if (key === "") delete this.secrets[id];
      else this.secrets[id] = key.slice(0, 500);
      dirtySecrets = true;
    }
    if (typeof speechKey === "string") {
      const id = this.speechKeyOf(next.speech);
      if (id === null) throw new ValidationError("speechKey", "this speech engine takes no key");
      if (speechKey === "") delete this.secrets[id];
      else this.secrets[id] = speechKey.slice(0, 500);
      dirtySecrets = true;
    }
    if (dirtySecrets) this.writeSecrets();
    this.writeSettings();
    return this.view();
  }

  private writeSettings(): void {
    const path = this.pathOf(VOICE_SETTINGS_FILE);
    if (path) this.atomicWrite(path, JSON.stringify(this.settings, null, 2), 0o644);
  }

  private writeSecrets(): void {
    const path = this.pathOf(VOICE_SECRETS_FILE);
    if (!path) return;
    const serialized = JSON.stringify(this.secrets, null, 2);
    const body = this.masterKey ? encryptSecretPayload(serialized, this.masterKey) : serialized;
    this.atomicWrite(path, body, 0o600);
  }

  private atomicWrite(path: string, body: string, mode: number): void {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, body, { mode });
      try {
        chmodSync(temp, mode);
      } catch {
        /* a file system without modes (Windows) keeps what it has */
      }
      renameSync(temp, path);
    } catch (error) {
      this.log(`voice: ${path} could not be written: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error("The voice settings could not be saved.");
    }
  }
}
