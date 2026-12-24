import { forwardRef, useCallback, type ComponentPropsWithoutRef } from "react";
import { useGlide } from "./glide.js";
import { cn } from "./primitives.js";

/** A list with one marker, which moves to the option the pointer or the arrow keys are on. */
export const GlideList = forwardRef<HTMLUListElement, ComponentPropsWithoutRef<"ul">>(function GlideList({ className, ...rest }, outer) {
  const glide = useGlide<HTMLUListElement>('[role="option"][aria-selected="true"]');
  const both = useCallback(
    (list: HTMLUListElement | null) => {
      glide(list);
      if (typeof outer === "function") outer(list);
      else if (outer) outer.current = list;
    },
    [glide, outer],
  );
  return <ul {...rest} ref={both} className={cn("glide-rows quick", className)} />;
});
