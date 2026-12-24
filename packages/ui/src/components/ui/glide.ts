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
  let left = 0;
  let where = "";
  let frame = 0;

  const place = () => {
    const on = box.querySelector<HTMLElement>(chosen);
    const outer = box.getBoundingClientRect();
    const inner = on?.getBoundingClientRect();
    if (!on || !inner || inner.width === 0 || outer.width === 0) {
      if (where !== "") left = performance.now();
      where = "";
      delete box.dataset["glide"];
      return;
    }
    // The page may be zoomed; positions are wanted in the box's own pixels.
    const scale = outer.width / (box.offsetWidth || outer.width) || 1;
    const x = (inner.left - outer.left) / scale - box.clientLeft + box.scrollLeft;
    const y = (inner.top - outer.top) / scale - box.clientTop + box.scrollTop;
    const next = `${x.toFixed(1)} ${y.toFixed(1)} ${(inner.width / scale).toFixed(1)} ${(inner.height / scale).toFixed(1)}`;
    if (next === where) return;
    // It glides when the choice changes. When the same item is only moved by what is around it, it moves with the item.
    const glides = last !== null && last !== on && last.isConnected && (where !== "" || performance.now() - left < LINGER);
    box.dataset["glide"] = glides ? "move" : "with";
    const [gx, gy, gw, gh] = next.split(" ");
    box.style.setProperty("--gx", `${gx}px`);
    box.style.setProperty("--gy", `${gy}px`);
    box.style.setProperty("--gw", `${gw}px`);
    box.style.setProperty("--gh", `${gh}px`);
    last = on;
    where = next;
  };
  const soon = () => {
    if (frame === 0)
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
  };

  place();
  const changed = new MutationObserver(soon);
  changed.observe(box, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "aria-selected", "aria-pressed", "aria-checked", "data-selected", "data-highlighted", "data-state"] });
  const resized = new ResizeObserver(soon);
  resized.observe(box);
  if (box.firstElementChild) resized.observe(box.firstElementChild);
  return () => {
    changed.disconnect();
    resized.disconnect();
    if (frame !== 0) cancelAnimationFrame(frame);
    delete box.dataset["glide"];
  };
}

/** For a group of choices: put the ref on the element that holds them all, whenever it comes to be there. */
export function useGlide<T extends HTMLElement>(chosen?: string): RefCallback<T> {
  const detach = useRef<(() => void) | null>(null);
  return useCallback(
    (box: T | null) => {
      detach.current?.();
      detach.current = box ? attachGlide(box, chosen) : null;
    },
    [chosen],
  );
}
