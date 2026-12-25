import { useEffect, type RefObject } from "react";
import { exciteSubstrate, type SubstrateTone } from "../../../rendering/index.js";
import { drawAttention } from "./presence.js";

/** The requests that have been announced already. */
const announced = new Set<string>();

/**
 * Something has just appeared that is worth a look: a request, a question, a notice. The assistant turns to it, and with a
 * `tone` the lattice behind the page carries the news outward from it. With an `id` it is news once, however often the
 * thread it waits in is opened.
 */
export function useNotice(ref: RefObject<Element | null>, tone?: SubstrateTone, id?: string): void {
  useEffect(() => {
    if (id !== undefined && announced.has(id)) return undefined;
    // After it has been laid out, and while it is still arriving.
    const frame = requestAnimationFrame(() => {
      if (id !== undefined) announced.add(id);
      drawAttention(ref.current);
      const box = tone ? ref.current?.getBoundingClientRect() : undefined;
      if (tone && box && box.width > 0) exciteSubstrate({ x: box.left + 30, y: box.top + 28, tone, energy: 0.85 });
    });
    return () => cancelAnimationFrame(frame);
  }, [ref, tone, id]);
}
