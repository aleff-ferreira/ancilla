import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "./primitives.js";

const COLLAPSE_EASE: [number, number, number, number] = [0.23, 1, 0.32, 1];
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(REDUCED_MOTION_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(REDUCED_MOTION_QUERY);
    setReduced(mq.matches);
    const onChange = (evt: MediaQueryListEvent) => setReduced(evt.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  return reduced;
}

/**
 * Animates vertical disclosure height using CSS grid row sizing (`0fr` -> `1fr`).
 * Children mount lazily upon the first open state and stay mounted to allow smooth closing.
 */
export function Collapse({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [hasOpened, setHasOpened] = useState(open);

  useEffect(() => {
    if (open && !hasOpened) {
      setHasOpened(true);
    }
  }, [open, hasOpened]);

  const containerStyle: CSSProperties = {
    gridTemplateRows: open ? "1fr" : "0fr",
    opacity: open ? 1 : 0,
  };

  const closedAttributes = open ? undefined : ({ inert: "" } as Record<string, string>);

  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-[var(--dur-disclosure,260ms)] ease-[var(--ease-out)] motion-reduce:transition-[opacity] motion-reduce:duration-[120ms]",
        className,
      )}
      style={containerStyle}
      aria-hidden={open ? undefined : true}
      {...closedAttributes}
    >
      <div className="min-h-0 overflow-hidden">{hasOpened ? children : null}</div>
    </div>
  );
}

/**
 * The mark of work under way: Ancilla's silicon die, a hexagon with six dendrites running from the soma in its middle to
 * the terminals at its corners, each with a gate half way along.
 *
 * The die is a still picture, painted once. What moves is light: two arcs that run round its edge against each other and
 * fronts that leave the soma along the dendrites. They are layers behind masks cut to the die's own lines, moved by
 * `transform` alone, so a page with a dozen of them costs the main thread nothing. No two periods share a beat, and it
 * says that something is running, never how far it has got.
 */
const SYNAPSE_ARMS = [
  { id: "0", d: "M 16 11.4 C 16 9.1, 14.5 7.4, 16 3.2", branch: "M 15.4 7.7 L 18.6 6.2", gate: [15.4, 7.7], end: [16, 3.2], tone: "var(--cyber)" },
  { id: "1", d: "M 19.9 13.7 C 21.9 12.6, 23.2 10.6, 27.1 9.6", branch: "M 22.8 11.5 L 24.4 14.4", gate: [22.8, 11.5], end: [27.1, 9.6], tone: "var(--brand)" },
  { id: "2", d: "M 19.9 18.3 C 21.9 19.4, 23.7 19.8, 27.1 22.4", branch: "M 22.9 19.8 L 21.3 22.6", gate: [22.9, 19.8], end: [27.1, 22.4], tone: "var(--ion)" },
  { id: "3", d: "M 16 20.6 C 16 22.9, 17.5 24.6, 16 28.8", branch: "M 16.6 24.3 L 13.4 25.8", gate: [16.6, 24.3], end: [16, 28.8], tone: "var(--cyber)" },
  { id: "4", d: "M 12.1 18.3 C 10.1 19.4, 8.8 21.4, 4.9 22.4", branch: "M 9.2 20.5 L 7.6 17.6", gate: [9.2, 20.5], end: [4.9, 22.4], tone: "var(--brand)" },
  { id: "5", d: "M 12.1 13.7 C 10.1 12.6, 8.3 12.2, 4.9 9.6", branch: "M 9.1 12.2 L 10.7 9.4", gate: [9.1, 12.2], end: [4.9, 9.6], tone: "var(--ion)" },
] as const;

const HEX_DIE_PATH = "M 16 3.2 L 27.1 9.6 L 27.1 22.4 L 16 28.8 L 4.9 22.4 L 4.9 9.6 Z";
const INNER_GATE_LATTICE = "M 16 7.8 L 23.1 11.9 L 23.1 20.1 L 16 24.2 L 8.9 20.1 L 8.9 11.9 Z";
const SOMA_COLLAR_PATH = "M 16 11.2 L 19.4 12.6 L 20.8 16 L 19.4 19.4 L 16 20.8 L 12.6 19.4 L 11.2 16 L 12.6 12.6 Z";
const SOMA_CORE_PATH = "M 16 12.6 L 19.4 16 L 16 19.4 L 12.6 16 Z";

export function PixelLoader({
  className,
  small = false,
}: {
  className?: string;
  small?: boolean;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const sizeClass = small ? "size-[15px]" : "size-[19px]";
  // Thin lines need a little more weight at 15 px than at 19.
  const k = small ? 1.18 : 1;
  return (
    <span
      aria-hidden="true"
      data-reduced-motion={reducedMotion ? "true" : undefined}
      className={cn("pixel-loader relative inline-flex shrink-0 items-center justify-center", sizeClass, className)}
    >
      <i className="pixel-loader-halo" />
      <svg viewBox="0 0 32 32" fill="none" className="pixel-loader-svg size-full overflow-visible">
        <path d={HEX_DIE_PATH} stroke="var(--brand)" strokeWidth={1.1 * k} strokeOpacity="0.34" strokeLinejoin="round" className="pixel-loader-ring" />
        <path d={INNER_GATE_LATTICE} pathLength={100} stroke="var(--cyber)" strokeWidth={0.6 * k} strokeOpacity="0.26" strokeDasharray="6 10.667" strokeLinejoin="round" className="pixel-loader-lattice" />
        <g className="pixel-loader-synapse-net">
          {SYNAPSE_ARMS.map((arm) => (
            <g key={arm.id} className={`pixel-loader-trace-${arm.id}`} stroke={arm.tone} strokeLinecap="round">
              <path d={arm.branch} strokeWidth={0.6 * k} strokeOpacity="0.32" />
              <path d={arm.d} strokeWidth={1.05 * k} strokeOpacity="0.4" />
              <rect x={arm.gate[0] - 0.85} y={arm.gate[1] - 0.85} width="1.7" height="1.7" rx="0.3" transform={`rotate(45 ${arm.gate[0]} ${arm.gate[1]})`} fill="var(--bg-raised)" strokeWidth="0.55" strokeOpacity="0.8" />
            </g>
          ))}
        </g>
        <g className="pixel-loader-terminals">
          {SYNAPSE_ARMS.map((arm) => (
            <circle key={arm.id} cx={arm.end[0]} cy={arm.end[1]} r={1.35 * k} fill={arm.tone} className={`pixel-loader-node-${arm.id}`} />
          ))}
        </g>
        <path d={SOMA_COLLAR_PATH} fill="var(--bg-raised)" fillOpacity="0.5" stroke="var(--cyber)" strokeOpacity="0.62" strokeWidth={0.9 * k} strokeLinejoin="round" className="pixel-loader-gate" />
      </svg>
      <span className="pixel-loader-edge">
        <i className="pixel-loader-light a" />
        <i className="pixel-loader-light b" />
      </span>
      <span className="pixel-loader-net">
        <i className="pixel-loader-front a" />
        <i className="pixel-loader-front b" />
      </span>
      <svg viewBox="0 0 32 32" className="pixel-loader-core">
        <path d={SOMA_CORE_PATH} fill="var(--cyber)" />
        <path d="M 16 13.9 L 18.1 16 L 16 18.1 L 13.9 16 Z" fill="var(--orb-core-hi)" />
      </svg>
    </span>
  );
}

const DIGIT_ROLL_DURATION_MS = 360;
const DIGIT_COOLDOWN_MS = 700;
const DIGIT_CELL_HEIGHT = "1.3em";

/**
 * Animated counter display that rolls changed digits vertically, snapping when
 * rapid consecutive updates arrive faster than the cooldown threshold.
 */
export function RollingDigits({
  value,
  className,
}: {
  value: string;
  className?: string;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const committedValueRef = useRef(value);
  const lastAnimationMsRef = useRef(Number.NEGATIVE_INFINITY);

  const [prevText, setPrevText] = useState(value);
  const [nextText, setNextText] = useState(value);
  const [isRolling, setIsRolling] = useState(false);
  const [hasShifted, setHasShifted] = useState(false);
  const [rollDirection, setRollDirection] = useState<"up" | "down">("up");

  useEffect(() => {
    if (committedValueRef.current === value) {
      return;
    }

    const prior = committedValueRef.current;
    committedValueRef.current = value;

    const timestamp = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (reducedMotion || timestamp - lastAnimationMsRef.current < DIGIT_COOLDOWN_MS) {
      lastAnimationMsRef.current = timestamp;
      setIsRolling(false);
      setHasShifted(false);
      setPrevText(value);
      setNextText(value);
      return;
    }

    lastAnimationMsRef.current = timestamp;
    const priorNumeric = Number.parseInt(prior, 10);
    const nextNumeric = Number.parseInt(value, 10);
    const isDecreasing = Number.isFinite(priorNumeric) && Number.isFinite(nextNumeric) && nextNumeric < priorNumeric;

    setRollDirection(isDecreasing ? "down" : "up");
    setPrevText(prior);
    setNextText(value);
    setHasShifted(false);
    setIsRolling(true);

    let rafInner = 0;
    const rafOuter = requestAnimationFrame(() => {
      rafInner = requestAnimationFrame(() => setHasShifted(true));
    });

    const settleTimer = window.setTimeout(() => {
      setIsRolling(false);
      setHasShifted(false);
      setPrevText(value);
    }, DIGIT_ROLL_DURATION_MS);

    return () => {
      cancelAnimationFrame(rafOuter);
      cancelAnimationFrame(rafInner);
      window.clearTimeout(settleTimer);
    };
  }, [reducedMotion, value]);

  const displayedText = isRolling ? nextText : prevText;

  return (
    <span className={cn("inline-flex tabular-nums", className)} aria-label={value}>
      {Array.from({ length: displayedText.length }, (_, idx) => {
        const oldChar = prevText[idx] ?? "";
        const newChar = displayedText[idx] ?? "";

        if (!isRolling || oldChar === newChar) {
          return (
            <span key={`${idx}-${newChar}`} aria-hidden="true" className="whitespace-pre">
              {newChar}
            </span>
          );
        }

        const isDown = rollDirection === "down";
        const firstGlyph = isDown ? newChar : oldChar;
        const secondGlyph = isDown ? oldChar : newChar;
        const initialOffset = isDown ? `-${DIGIT_CELL_HEIGHT}` : "0";
        const targetOffset = isDown ? "0" : `-${DIGIT_CELL_HEIGHT}`;

        return (
          <span
            key={`${idx}-${oldChar}-${newChar}-${rollDirection}`}
            aria-hidden="true"
            className="relative inline-block overflow-hidden whitespace-pre"
            style={{ height: DIGIT_CELL_HEIGHT, lineHeight: DIGIT_CELL_HEIGHT, alignSelf: "center" }}
          >
            <span
              className="flex flex-col"
              style={{
                transition: "transform 320ms cubic-bezier(0.4, 0, 0.2, 1)",
                transform: `translateY(${hasShifted ? targetOffset : initialOffset})`,
              }}
            >
              <span style={{ height: DIGIT_CELL_HEIGHT, lineHeight: DIGIT_CELL_HEIGHT }}>{firstGlyph}</span>
              <span style={{ height: DIGIT_CELL_HEIGHT, lineHeight: DIGIT_CELL_HEIGHT }}>{secondGlyph}</span>
            </span>
          </span>
        );
      })}
    </span>
  );
}

/**
 * Transitions between icon glyphs with a crisp scale and opacity dissolve,
 * falling back to a 120ms opacity fade when reduced motion is requested.
 */
export function SwapIcon({
  value,
  children,
  className,
}: {
  value: string;
  children: ReactNode;
  className?: string;
}) {
  const motionReduce = useReducedMotion();
  const reactiveReduce = usePrefersReducedMotion();
  const prefersReducedMotion = Boolean(motionReduce || reactiveReduce);

  return (
    <span className={cn("relative inline-grid shrink-0 place-items-center", className)}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          aria-hidden="true"
          initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
          animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
          exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
          transition={{ duration: prefersReducedMotion ? 0.12 : 0.16, ease: COLLAPSE_EASE }}
          className="col-start-1 row-start-1 inline-flex items-center justify-center"
        >
          {children}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
