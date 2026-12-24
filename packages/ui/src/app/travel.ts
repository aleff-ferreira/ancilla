import { useLayoutEffect, useReducer, useRef } from "react";
import { flushSync } from "react-dom";
import { getRenderCapabilities } from "../rendering/index.js";
import type { Route } from "../model/store.js";

type Travels = (update: () => void) => { readonly finished: Promise<unknown>; readonly ready: Promise<unknown>; readonly updateCallbackDone: Promise<unknown> };

/** Whether this platform can carry a surface from one view to the next, and the user has not asked for stillness. */
function travels(): Travels | null {
  if (typeof document === "undefined" || document.visibilityState !== "visible") return null;
  const start = (document as Document & { startViewTransition?: Travels }).startViewTransition;
  return typeof start === "function" && !getRenderCapabilities().reducedMotion ? start.bind(document) : null;
}

const fromHome = (from: Route, to: Route): boolean => (from.kind === "home" || from.kind === "new") && to.kind === "thread";

/**
 * The route to show. A message sent from Home opens its thread, and the composer it was written in goes there with it:
 * the slab moves from the middle of the page to the dock, because it is the same slab. Every other change of route, and
 * every platform without view transitions, shows the new view at once.
 */
export function useTravel(route: Route): Route {
  const shown = useRef(route);
  /** Where the slab is on its way to; one journey at a time, however often the page redraws under it. */
  const bound = useRef<Route | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const leaves = shown.current !== route && fromHome(shown.current, route) && (bound.current === route || travels() !== null);
  if (!leaves) shown.current = route;

  useLayoutEffect(() => {
    if (shown.current === route || bound.current === route) return;
    const start = travels();
    const arrive = () => {
      bound.current = null;
      if (shown.current === route) return;
      shown.current = route;
      flushSync(redraw);
    };
    if (!start) {
      arrive();
      return;
    }
    bound.current = route;
    const root = document.documentElement;
    root.dataset["travel"] = "send";
    const done = () => {
      delete root.dataset["travel"];
      if (bound.current === route) arrive();
    };
    try {
      const journey = start(arrive);
      // A journey cut short (the window hidden, another one begun) still arrives; there is nothing to report.
      for (const step of [journey.ready, journey.updateCallbackDone]) step.catch(() => undefined);
      journey.finished.then(done, done);
    } catch {
      done();
    }
  }, [route]);
  return shown.current;
}
