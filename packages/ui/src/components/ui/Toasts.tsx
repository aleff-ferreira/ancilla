import { forwardRef, useCallback, useRef, type JSX, type ReactNode } from "react";
import { CheckIcon, InfoIcon, WarningCircleIcon, XIcon } from "./icons.js";
import { AnimatePresence, motion, type Transition } from "motion/react";
import { useApp, useController } from "../../app/context.js";
import type { Toast } from "../../model/store.js";
import { useReducedMotionPreference } from "../../rendering/index.js";
import { useNotice } from "../assistant/companion/useNotice.js";
import { cn } from "./primitives.js";

const TOAST_SPRING_PHYSICS: Transition = { type: "spring", stiffness: 440, damping: 32, mass: 0.7 };
const REDUCED_MOTION_FADE: Transition = { duration: 0.12, ease: [0.23, 1, 0.32, 1] };
const DISMISSAL_BEZIER = [0.23, 1, 0.32, 1] as const;
const LATERAL_DRAG_BOUNDS = { left: 0, right: 0 };
const ELASTIC_PULL = 0.18;
const FADED_OUT = Object.freeze({ opacity: 0 });

const TOAST_CONTAINER_CLASS = "pointer-events-none fixed right-4 bottom-4 z-[var(--z-toast)] flex w-[min(380px,calc(100vw-32px))] flex-col gap-2";
const TOAST_WRAPPER_CLASS = "pointer-events-auto relative";
const DISMISS_BUTTON_CLASS = "key key-ghost inline-flex size-7 shrink-0 items-center justify-center rounded-full";
const ACTION_BUTTON_CLASS = "key key-secondary mt-2 inline-flex h-7 items-center rounded-full px-3 text-xs font-medium";

function resolveToneTheme(tone: Toast["tone"]): { glyph: ReactNode; badgeClasses: string } {
  switch (tone) {
    case "error":
      return { glyph: <WarningCircleIcon size={14} />, badgeClasses: "lamp lamp-danger" };
    case "success":
      return { glyph: <CheckIcon size={14} />, badgeClasses: "lamp lamp-ok" };
    default:
      return { glyph: <InfoIcon size={14} />, badgeClasses: "lamp" };
  }
}

interface ToastNotificationCardProps {
  toast: Toast;
  reducedMotion: boolean;
  onDismiss: (id: number) => void;
}

/** Takes a ref: that is how the stack lifts a leaving card out of the way, so the others close the gap while it goes. */
const ToastNotificationCard = forwardRef<HTMLLIElement, ToastNotificationCardProps>(function ToastNotificationCard({ toast, reducedMotion, onDismiss }, ref) {
  const { glyph, badgeClasses } = resolveToneTheme(toast.tone);
  const isAlertRole = toast.tone === "error";
  const card = useRef<HTMLDivElement>(null);
  useNotice(card);

  const spawnPose = reducedMotion ? FADED_OUT : { opacity: 0, y: 18, scale: 0.97 };
  const visiblePose = reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 };
  const departPose = reducedMotion
    ? FADED_OUT
    : { opacity: 0, x: 28, scale: 0.97, transition: { duration: 0.16, ease: DISMISSAL_BEZIER } };

  const onDragRelease = (_: unknown, gesture: { offset: { x: number }; velocity: { x: number } }) => {
    if (Math.abs(gesture.offset.x) > 72 || Math.abs(gesture.velocity.x) > 520) {
      onDismiss(toast.id);
    }
  };

  const onExecuteAction = () => {
    const actionRunner = toast.action;
    if (actionRunner) {
      actionRunner.run();
      onDismiss(toast.id);
    }
  };

  return (
    <motion.li
      ref={ref}
      layout={!reducedMotion}
      initial={spawnPose}
      animate={visiblePose}
      exit={departPose}
      transition={reducedMotion ? REDUCED_MOTION_FADE : TOAST_SPRING_PHYSICS}
      drag={reducedMotion ? false : "x"}
      dragConstraints={LATERAL_DRAG_BOUNDS}
      dragElastic={ELASTIC_PULL}
      onDragEnd={onDragRelease}
      className={TOAST_WRAPPER_CLASS}
    >
      <div ref={card} role={isAlertRole ? "alert" : "status"} data-tone={toast.tone} className="notice-card ancilla-surface-glass flex items-start gap-3 rounded-2xl p-3 shadow-pop">
        <span className={cn("mt-px inline-flex size-7 shrink-0 items-center justify-center rounded-full", badgeClasses)}>
          {glyph}
        </span>
        <div className="flex-1 min-w-0 pt-0.5">
          <span className="block text-sm leading-5 font-medium text-fg">{toast.title}</span>
          {toast.detail && <p className="mt-0.5 line-clamp-3 text-xs leading-4 break-words text-muted">{toast.detail}</p>}
          {toast.action && (
            <button type="button" onClick={onExecuteAction} className={ACTION_BUTTON_CLASS}>
              <span>{toast.action.label}</span>
            </button>
          )}
        </div>
        <button type="button" aria-label="Dismiss" onClick={() => onDismiss(toast.id)} className={DISMISS_BUTTON_CLASS}><XIcon size={14} /></button>
      </div>
    </motion.li>
  );
});

export function Toasts(): JSX.Element {
  const controller = useController();
  const dismiss = useCallback((id: number) => controller.dismissToast(id), [controller]);
  const currentToasts = useApp((state) => state.toasts);
  const isReduced = useReducedMotionPreference();

  return (
    <ol aria-live="polite" aria-atomic="false" className={TOAST_CONTAINER_CLASS}>
      <AnimatePresence initial={false} mode="popLayout" anchorY="bottom">
        {currentToasts.map((item) => (
          <ToastNotificationCard key={item.id} toast={item} reducedMotion={isReduced} onDismiss={dismiss} />
        ))}
      </AnimatePresence>
    </ol>
  );
}
