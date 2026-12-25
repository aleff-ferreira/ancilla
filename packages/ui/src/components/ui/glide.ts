import { useCallback, useRef, type RefCallback } from "react";

/**
 * One marker per group, which moves to whatever is chosen instead of vanishing here and appearing there. The stylesheet
 * draws it (`[data-glide]`) and gives it its spring; this only says where it belongs. Until it has been placed, and
 * wherever this never runs, each chosen item draws its own marker, so nothing depends on it.
 */

/** How long the marker remembers where it was while nothing is chosen: the time it takes to cross a gap between two rows. */
const LINGER = 260;

const CHOSEN = '[aria-current="page"],[aria-selected="true"],[aria-pressed="true"],[aria-checked="true"],[data-selected="true"]';

export function attachGlide(box: HTMLElement, chosen: string = CHOSEN): () => void {
  if (typeof MutationObserver === "undefined" || typeof ResizeObserver === "undefined") return () => {};
  let last: Element | null = null;
  let where = "";
  let frame = 0;
  let lingering: ReturnType<typeof setTimeout> | undefined;

  /**
   * Where an item is, in the box's own pixels, since the page may be zoomed. A list that scrolls inside the box cuts off
   * what has gone past its edge, and an item of which nothing is seen has no place.
   */
  const placeOf = (item: Element): string | null => {
    const outer = box.getBoundingClientRect();
    let { left, top, bottom, width } = item.getBoundingClientRect();
    for (let list = item.parentElement; list && list !== box; list = list.parentElement) {
      if (!/auto|scroll/.test(getComputedStyle(list).overflowY)) continue;
      const edge = list.getBoundingClientRect();
      top = Math.max(top, edge.top);
      bottom = Math.min(bottom, edge.bottom);
    }
    if (outer.width === 0 || width === 0 || bottom <= top) return null;
    const scale = outer.width / (box.offsetWidth || outer.width) || 1;
    const x = (left - outer.left) / scale - box.clientLeft + box.scrollLeft;
    const y = (top - outer.top) / scale - box.clientTop + box.scrollTop;
    return `${x.toFixed(1)} ${y.toFixed(1)} ${(width / scale).toFixed(1)} ${((bottom - top) / scale).toFixed(1)}`;
  };
  const put = (how: "move" | "with", at: string) => {
    const [gx, gy, gw, gh] = at.split(" ");
    box.dataset["glide"] = how;
    box.style.setProperty("--gx", `${gx}px`);
    box.style.setProperty("--gy", `${gy}px`);
    box.style.setProperty("--gw", `${gw}px`);
    box.style.setProperty("--gh", `${gh}px`);
    where = at;
  };
  /** Unseen, it still takes up room in its last place, and would keep a list that has become shorter as long as it was. */
  const forget = () => {
    for (const side of ["--gx", "--gy", "--gw", "--gh"]) box.style.removeProperty(side);
    last = null;
    where = "";
  };

  const place = () => {
    const on = box.querySelector(chosen);
    const next = on && placeOf(on);
    if (!next) {
      if (box.dataset["glide"]) lingering = setTimeout(forget, LINGER);
      delete box.dataset["glide"];
      if (last && !last.isConnected) forget();
      return;
    }
    clearTimeout(lingering);
    // It glides when the choice changes. When the same item is only moved by what is around it, it moves with the item.
    const from = last !== on && last?.isConnected ? placeOf(last) : null;
    last = on;
    // The marker is there already, even if another item has taken the last one's place.
    if (next === where && box.dataset["glide"]) return;
    if (from && from !== where) {
      // The item it was on has moved too. Reading the layout makes that item's new place the one the glide starts from.
      put("with", from);
      void box.offsetWidth;
    }
    put(from ? "move" : "with", next);
  };
  const soon = () => {
    if (frame === 0)
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
  };
  // The box takes the marker along when it scrolls. A list inside it takes only its rows.
  const scrolled = (event: Event) => {
    if (event.target !== box) soon();
  };

  place();
  const changed = new MutationObserver(soon);
  changed.observe(box, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "aria-selected", "aria-pressed", "aria-checked", "data-selected", "data-highlighted", "data-state"] });
  const resized = new ResizeObserver(soon);
  resized.observe(box);
  if (box.firstElementChild) resized.observe(box.firstElementChild);
  box.addEventListener("scroll", scrolled, true);
  return () => {
    changed.disconnect();
    resized.disconnect();
    box.removeEventListener("scroll", scrolled, true);
    clearTimeout(lingering);
    if (frame !== 0) cancelAnimationFrame(frame);
    delete box.dataset["glide"];
  };
}

/** For a group of choices: put the ref on the element that holds them all, whenever it comes to be there. */
export function useGlide<T extends HTMLElement>(chosen?: string): RefCallback<T> {
  const given = useRef<T | null>(null);
  const held = useRef<T | null>(null);
  const detach = useRef<(() => void) | null>(null);
  return useCallback(
    (box: T | null) => {
      const settle = () => {
        if (held.current === given.current) return;
        detach.current?.();
        held.current = given.current;
        detach.current = held.current ? attachGlide(held.current, chosen) : null;
      };
      given.current = box;
      // Some lists let go of their element and take it up again on every render; the marker must not start anew each time.
      if (box) settle();
      else queueMicrotask(settle);
    },
    [chosen],
  );
}
