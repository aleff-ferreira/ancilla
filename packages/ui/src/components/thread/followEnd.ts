import { useCallback, useEffect, useRef } from "react";
import { useStickToBottom, type StickToBottomState } from "use-stick-to-bottom";

/**
 * Keeps the browser from moving the position of a view on its own.
 *
 * `use-stick-to-bottom` follows what is added. When the position goes back, it takes that for the user scrolling up and
 * lets go. But the browser puts the position back as well, whenever there is less left to scroll: because the view got
 * taller, or because what it shows got shorter. WebKit does so even for a size that is gone again before anything is
 * painted. Two things make such sizes. One is a script that asks for a size in the middle of a change: on every key, the
 * composer makes itself one line high to measure its text. The other is how WebKit handles container queries: when an
 * element with a `container-type`, such as the thread's column, is new or gets a new style, the page is first laid out
 * without what is new inside it. A row that takes the place of another is missing then, and so is the ensemble panel.
 *
 * So the view, and the element in it that holds the content, do not take their heights from the layout. They keep the ones
 * they have and get the next ones here, when the layout has settled and nothing is painted yet, together with the position
 * that belongs to them. The elements lie inside each other: the frame, the view, the holder, the content.
 */
function holdPosition(content: HTMLElement, state: StickToBottomState): () => void {
  const holder = content.parentElement;
  const view = holder?.parentElement;
  const frame = view?.parentElement;
  if (!holder || !view || !frame || typeof ResizeObserver === "undefined") return () => {};
  let height = 0;
  const observer = new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      if (target === content) {
        holder.style.minHeight = `${content.offsetHeight}px`;
        continue;
      }
      if (contentRect.height === height) continue;
      const grew = contentRect.height > height;
      const { isAtBottom: follows, isNearBottom: near, scrollTop: top, scrollDifference: left } = state;
      height = contentRect.height;
      view.style.height = `${height}px`;
      // More room shows more: the position goes back only as far as the end does. With less, the text at the lower edge
      // stays there, also for someone who is so near to the end that it counts as there. Further up, nothing moves.
      if (follows && grew) state.scrollTop = Math.min(top, state.calculatedTargetScrollTop);
      else if (follows || near) state.scrollTop = state.calculatedTargetScrollTop - left;
    }
  });
  observer.observe(content);
  observer.observe(frame);
  return () => {
    observer.disconnect();
    holder.style.minHeight = "";
    view.style.height = "";
  };
}

/**
 * A view that stays at its end while it is there, and goes there when the user has sent something. `sent` is the number of
 * what the user last sent to this thread, or 0.
 */
export function useFollowEnd(sent: number) {
  const { scrollRef, contentRef, isAtBottom, scrollToBottom, state } = useStickToBottom({ initial: "instant", resize: "smooth" });

  const release = useRef<(() => void) | null>(null);
  const holdRef = useCallback(
    (content: HTMLElement | null) => {
      release.current?.();
      // Observers are called in the order they were made: the heights have to be right before the library reads them.
      release.current = content ? holdPosition(content, state) : null;
      contentRef(content);
    },
    [contentRef, state],
  );

  const seen = useRef(sent);
  useEffect(() => {
    if (sent === seen.current) return;
    seen.current = sent;
    if (sent > 0) void scrollToBottom();
  }, [sent, scrollToBottom]);

  return { scrollRef, contentRef: holdRef, isAtBottom, scrollToBottom };
}
