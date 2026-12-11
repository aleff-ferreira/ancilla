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
  activeSessionId?: string | null;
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

/** The Ancilla thread ID currently open on screen, or null when not viewing a thread. */
export function activeVoiceSessionId(state: AppState | null | undefined): string | null {
  const route = state?.route;
  return route?.kind === "thread" ? route.sessionId : null;
}

/** Coarse route kind currently open in the UI. */
export function activeVoiceRoute(state: AppState | null | undefined): string | null {
  return state?.route?.kind ?? null;
}

/** Resolves the voice call's project for the current UI route, keeping General threads scoped to null instead of a default project. */
export function resolveVoiceProjectForState(state: AppState | null | undefined, fallbackProject: string | null): string | null {
  const route = activeVoiceRoute(state);
  if (route === "thread" || route === "new") {
    return activeVoiceProject(state);
  }
  return activeVoiceProject(state) ?? fallbackProject;
}

let detachContextWatcher: (() => void) | null = null;

/** Starts a call. Does nothing when one is already live. Must be called from the click that asked for it: the browser ties the microphone prompt and the audio to that gesture. */
export function startCall(controller: AncillaController, options: TalkOptions = {}): CallSession {
  if (active && callIsLive(active)) return active;
  detachContextWatcher?.();
  detachContextWatcher = null;
  const io = browserCallIO(
    () => controller.voiceSocketUrl(),
    () => controller.prepareVoiceSocket(),
  );
  const initialState = controller.store?.get();
  const initialActiveProject = activeVoiceProject(initialState);
  const fallbackProject = options.project !== undefined ? options.project : null;
  const project = options.project !== undefined ? options.project : initialActiveProject;
  const activeSessionId = options.activeSessionId !== undefined ? options.activeSessionId : activeVoiceSessionId(initialState);
  const session = new CallSession(io, {
    mode: options.mode ?? "hands-free", lang: null, project,
    activeSessionId,
    ...(options.resume ? { resume: options.resume } : {}),
    operateControl: operateNamedControl,
    openTab(tab) {
      wantAssistantTab(tab);
      controller.navigate({ kind: "assistant" });
    },
  });
  active = session;
  const pushContext = (): void => {
    if (session !== active || !callIsLive(session)) return;
    const nextState = controller.store?.get();
    if (!nextState) return;
    const nextSessionId = activeVoiceSessionId(nextState);
    const nextRoute = activeVoiceRoute(nextState);
    const nextProject = resolveVoiceProjectForState(nextState, fallbackProject);
    session.updateContext({ sessionId: nextSessionId, project: nextProject, route: nextRoute });
  };
  if (controller.store?.subscribe) {
    detachContextWatcher = controller.store.subscribe(pushContext);
  }
  let live = callIsLive(session);
  session.subscribe(() => {
    const next = callIsLive(session);
    if (session === active && next !== live) {
      live = next;
      if (!next) {
        detachContextWatcher?.();
        detachContextWatcher = null;
      }
      notify();
    } else if (session === active && session.view.status === "ready") {
      pushContext();
    }
  });
  notify();
  void session.start();
  return session;
}

/** Hangs up if the call is live, and takes it off the screen. */
export function closeCall(): void {
  detachContextWatcher?.();
  detachContextWatcher = null;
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
