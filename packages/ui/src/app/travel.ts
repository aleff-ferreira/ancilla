import { useLayoutEffect, useReducer, useRef } from "react";
import { flushSync } from "react-dom";
import { getEffectsPreference, getRenderCapabilities, renderScheduler } from "../rendering/index.js";
import type { Route } from "../model/store.js";

type Travels = (update: () => void) => { readonly finished: Promise<unknown>; readonly ready: Promise<unknown>; readonly updateCallbackDone: Promise<unknown> };

/** On a machine that was behind with its frames within this time, the journey would be a pause. */
const BEHIND_MS = 5 * 60_000;
/** A journey that takes longer than this to set out was one. */
const SLOW_START_MS = 400;
let slow = false;

/** Whether there is time for a journey now. Whoever wants all visual effects gets it in any case. */
const inTime = (): boolean =>
  getEffectsPreference() === "full" || (!slow && document.documentElement?.dataset["quality"] !== "low" && renderScheduler.sinceLowest > BEHIND_MS);

/** Whether this platform can carry a surface from one view to the next, and the user has not asked for stillness. */
function travels(): Travels | null {
  if (typeof document === "undefined" || document.visibilityState !== "visible" || !inTime()) return null;
  const start = (document as Document & { startViewTransition?: Travels }).startViewTransition;
  return typeof start === "function" && !getRenderCapabilities().reducedMotion ? start.bind(document) : null;
}

/** How long after a message is sent its thread may still open and be what the message was sent to. */
const DEPARTURE_MS = 6000;
let departed = -Infinity;
/** The threads there were when it left. The one it opens is none of them. */
let there: Readonly<Record<string, unknown>> = {};
let traveling = false;

/** A message is on its way out of this composer. If that opens a thread, the composer goes along. */
export function departWith(composer: Element | null, threads: Readonly<Record<string, unknown>>): void {
  const at = composer?.getBoundingClientRect();
  if (!composer || !at || at.width === 0) return;
  // Only what is in plain view can be seen to travel: on a narrow window the sidebar may lie over it.
  const seen = document.elementFromPoint(at.left + Math.min(24, at.width / 2), at.top + at.height / 2);
  if (!seen || !composer.contains(seen)) return;
  departed = performance.now();
  there = threads;
}

/**
 * Whether this is the thread that a message on its way opens. The page the message leaves does not list it any more: the list
 * would push the composer aside just as it sets out.
 */
export const isDestination = (sessionId: string): boolean => !(sessionId in there) && (traveling || performance.now() - departed < DEPARTURE_MS);

const isSend = (from: Route, to: Route): boolean =>
  (from.kind === "home" || from.kind === "new") && to.kind === "thread" && isDestination(to.sessionId);

/**
 * The route to show. A message sent from Home opens its thread, and the composer it was written in goes there with it:
 * the slab moves from the middle of the page to the dock, because it is the same slab. Every other change of route (a thread
 * picked from the sidebar, a page opened at an address), and every platform without view transitions or without the time for
 * one, shows the new view at once.
 */
export function useTravel(route: Route): Route {
  const shown = useRef(route);
  /** Where the slab is on its way to; one journey at a time, however often the page redraws under it. */
  const bound = useRef<Route | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const leaves = shown.current !== route && (bound.current === route || (isSend(shown.current, route) && travels() !== null));
  if (!leaves) shown.current = route;

  useLayoutEffect(() => {
    if (shown.current === route || bound.current === route) return;
    const start = travels();
    const arrive = () => {
      bound.current = null;
      traveling = false;
      if (shown.current === route) return;
      shown.current = route;
      flushSync(redraw);
    };
    if (!start) {
      arrive();
      return;
    }
    bound.current = route;
    departed = -Infinity;
    traveling = true;
    const root = document.documentElement;
    root.dataset["travel"] = "send";
    const left = performance.now();
    const done = () => {
      delete root.dataset["travel"];
      if (bound.current === route) arrive();
    };
    try {
      const journey = start(arrive);
      // A journey cut short (the window hidden, another one begun) still arrives; there is nothing to report.
      for (const step of [journey.ready, journey.updateCallbackDone]) step.catch(() => undefined);
      void journey.ready.then(() => { slow ||= performance.now() - left > SLOW_START_MS; }, () => undefined);
      journey.finished.then(done, done);
    } catch {
      done();
    }
  }, [route]);
  return shown.current;
}
