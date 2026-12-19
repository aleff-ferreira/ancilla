import { useSyncExternalStore } from "react";

export const VOICE_SPECTRUM_BANDS = 8;

export interface VoiceTelemetrySnapshot {
  readonly micRms: number;
  readonly voiceRms: number;
  readonly bands: Float32Array;
  readonly active: boolean;
  readonly speaking: boolean;
  readonly listening: boolean;
  readonly updatedAt: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function createEmptySnapshot(): VoiceTelemetrySnapshot {
  return {
    micRms: 0,
    voiceRms: 0,
    bands: new Float32Array(VOICE_SPECTRUM_BANDS),
    active: false,
    speaking: false,
    listening: false,
    updatedAt: 0,
  };
}

let currentSnapshot: VoiceTelemetrySnapshot = createEmptySnapshot();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function getVoiceTelemetry(): VoiceTelemetrySnapshot {
  return currentSnapshot;
}

export function subscribeVoiceTelemetry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishVoiceTelemetry(update: {
  micRms?: number;
  voiceRms?: number;
  bands?: ArrayLike<number>;
  active?: boolean;
  speaking?: boolean;
  listening?: boolean;
}): void {
  const nextBands = new Float32Array(VOICE_SPECTRUM_BANDS);
  const src = update.bands;
  if (src) {
    const len = Math.min(VOICE_SPECTRUM_BANDS, src.length);
    for (let i = 0; i < len; i++) {
      nextBands[i] = clamp01(src[i] ?? 0);
    }
  } else {
    nextBands.set(currentSnapshot.bands);
  }

  const nextMic = update.micRms !== undefined ? clamp01(update.micRms) : currentSnapshot.micRms;
  const nextVoice = update.voiceRms !== undefined ? clamp01(update.voiceRms) : currentSnapshot.voiceRms;
  const nextActive = update.active ?? currentSnapshot.active;
  const nextSpeaking = update.speaking ?? currentSnapshot.speaking;
  const nextListening = update.listening ?? currentSnapshot.listening;

  currentSnapshot = {
    micRms: nextMic,
    voiceRms: nextVoice,
    bands: nextBands,
    active: nextActive,
    speaking: nextSpeaking,
    listening: nextListening,
    updatedAt: Date.now(),
  };
  emit();
}

export function resetVoiceTelemetry(): void {
  if (
    !currentSnapshot.active &&
    currentSnapshot.micRms === 0 &&
    currentSnapshot.voiceRms === 0 &&
    !currentSnapshot.speaking &&
    !currentSnapshot.listening
  ) {
    return;
  }
  currentSnapshot = createEmptySnapshot();
  emit();
}

const SSR_SNAPSHOT: VoiceTelemetrySnapshot = createEmptySnapshot();

export function useVoiceTelemetry(): VoiceTelemetrySnapshot {
  return useSyncExternalStore(
    subscribeVoiceTelemetry,
    getVoiceTelemetry,
    () => SSR_SNAPSHOT,
  );
}
