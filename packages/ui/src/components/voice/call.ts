import { useSyncExternalStore } from "react";
import { operateNamedControl } from "../../model/voice/screenControls.js";
import { wantAssistantTab } from "../../model/wantedTab.js";
import type { AncillaController } from "../../model/controller.js";
import type { AppState } from "../../model/store.js";
import type { CallView } from "../../model/voice/callState.js";
import { browserCallIO } from "../../model/voice/browser.js";
import type { CallMode } from "../../model/voice/protocol.js";
import { CallSession } from "../../model/voice/session.js";
import type { VoiceStatusView } from "../../types.js";

/**
 * The one call the page may have. It lives outside any component so that it goes on while the person moves between
 * pages (a call to the assistant is not a screen, it is something the app is doing), and the dock that shows it can be
 * mounted anywhere.
 */

let active: CallSession | null = null;
const watchers = new Set<() => void>();

function syncTauriVoiceCallActive(isLive: boolean): void {
  if (typeof window === "undefined") return;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: (cmd: string, args: Record<string, unknown>) => Promise<unknown> } })
    .__TAURI_INTERNALS__;
  if (internals && typeof internals.invoke === "function") {
    void internals.invoke("set_voice_call_active", { active: isLive }).catch(() => undefined);
  }
}

function notify(): void {
  syncTauriVoiceCallActive(callIsLive(active));
  for (const watcher of [...watchers]) watcher();
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

/** The call in progress, or the one that just ended and is still on screen; null when there is none. */
export function useCallSession(): CallSession | null {
  return useSyncExternalStore(watch, () => active, () => null);
}

/** Whether the active call can be ended from a launch button. */
export function useCallLive(): boolean {
  return useSyncExternalStore(watch, () => callIsLive(active), () => false);
}

const IDLE_VIEW: CallView | null = null;

/** What the call shows now, kept current as the server speaks. */
export function useCallView(session: CallSession | null): CallView | null {
  return useSyncExternalStore(
    (listener) => (session ? session.subscribe(listener) : () => undefined),
    () => (session ? session.view : IDLE_VIEW),
    () => IDLE_VIEW,
  );
}

export function callIsLive(session: CallSession | null): boolean {
  const status = session?.view.status;
  return status === "connecting" || status === "ready";
}

export interface TalkOptions {
  mode?: CallMode;
  project?: string | null;
  resume?: string | null;
}

/** A call inherits only an explicitly opened thread or project draft. */
export function activeVoiceProject(state: AppState | null | undefined): string | null {
  if (!state) return null;
  const route = state.route;
  if (route?.kind === "thread") {
    const cwd = state.sessions?.[route.sessionId]?.cwd;
    if (cwd) return cwd;
  } else if (route?.kind === "new" && route.cwd) {
    return route.cwd;
  }
  return null;
}

/** Starts a call. Does nothing when one is already live. Must be called from the click that asked for it: the browser ties the microphone prompt and the audio to that gesture. */
export function startCall(controller: AncillaController, options: TalkOptions = {}): CallSession {
  if (active && callIsLive(active)) return active;
  const io = browserCallIO(
    () => controller.voiceSocketUrl(),
    () => controller.prepareVoiceSocket(),
  );
  const project = options.project !== undefined ? options.project : activeVoiceProject(controller.store?.get());
  const session = new CallSession(io, {
    mode: options.mode ?? "hands-free", lang: null, project,
    ...(options.resume ? { resume: options.resume } : {}),
    operateControl: operateNamedControl,
    openTab(tab) {
      wantAssistantTab(tab);
      controller.navigate({ kind: "assistant" });
    },
  });
  active = session;
  let live = callIsLive(session);
  session.subscribe(() => {
    const next = callIsLive(session);
    if (session === active && next !== live) {
      live = next;
      notify();
    }
  });
  notify();
  void session.start();
  return session;
}

/** Hangs up if the call is live, and takes it off the screen. */
export function closeCall(): void {
  const session = active;
  active = null;
  if (session && callIsLive(session)) session.end();
  notify();
}

/** Reads the voice's status, for the places that decide whether a call can be made. */
export async function readVoiceStatus(controller: AncillaController): Promise<VoiceStatusView | null> {
  try {
    return await controller.voice<VoiceStatusView>("GET", "");
  } catch {
    return null;
  }
}
