import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "./primitives.js";

const COLLAPSE_EASE: [number, number, number, number] = [0.23, 1, 0.32, 1];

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
      className={cn("grid transition-[grid-template-rows,opacity] duration-[260ms] ease-out", className)}
      style={containerStyle}
      aria-hidden={open ? undefined : true}
      {...closedAttributes}
    >
      <div className="min-h-0 overflow-hidden">{hasOpened ? children : null}</div>
    </div>
  );
}

/**
 * Ancilla Quantum Harmonic Singularity Orb: layered 3D-precessing gyroscopic shells,
 * staggered expanding resonance ripples, parallax counter-orbiting photonic comets with
 * curved plasma trails, and a symmetrical incandescent faceted crystal core.
 */
export function PixelLoader({
  className,
  small = false,
}: {
  className?: string;
  small?: boolean;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "ancilla";
  const ringGradId = `ancilla-pl-g-${uid}`;
  const arcTailGradId = `ancilla-pl-t-${uid}`;
  const innerTailGradId = `ancilla-pl-it-${uid}`;
  const orbitGradAId = `ancilla-pl-oa-${uid}`;
  const orbitGradBId = `ancilla-pl-ob-${uid}`;
  const orbitGradCId = `ancilla-pl-oc-${uid}`;
  const haloGradId = `ancilla-pl-h-${uid}`;
  const coreCoronaId = `ancilla-pl-c-${uid}`;
  const coreStarId = `ancilla-pl-st-${uid}`;
  const sparkGlowId = `ancilla-pl-s-${uid}`;
  const sizeClass = small ? "size-[15px]" : "size-[19px]";

  return (
    <span
      aria-hidden="true"
      className={cn("pixel-loader relative inline-flex shrink-0 items-center justify-center", sizeClass, className)}
    >
      <svg
        viewBox="0 0 32 32"
        fill="none"
        className="pixel-loader-svg size-full overflow-visible"
      >
        <defs>
          <linearGradient id={ringGradId} x1="4" y1="6" x2="28" y2="26" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0" />
            <stop offset="42%" stopColor="var(--brand)" stopOpacity="0.86" />
            <stop offset="80%" stopColor="var(--cyber)" stopOpacity="0.98" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="0.98" />
          </linearGradient>
          <linearGradient id={arcTailGradId} x1="4" y1="16" x2="16" y2="1.9" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0" />
            <stop offset="52%" stopColor="var(--cyber)" stopOpacity="0.78" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="1" />
          </linearGradient>
          <linearGradient id={innerTailGradId} x1="24" y1="13" x2="16" y2="7.8" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0" />
            <stop offset="55%" stopColor="var(--brand-text)" stopOpacity="0.72" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="0.96" />
          </linearGradient>
          <linearGradient id={orbitGradAId} x1="4" y1="11" x2="28" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.14" />
            <stop offset="38%" stopColor="var(--brand)" stopOpacity="0.88" />
            <stop offset="72%" stopColor="var(--cyber)" stopOpacity="0.94" />
            <stop offset="100%" stopColor="var(--brand-text)" stopOpacity="0.18" />
          </linearGradient>
          <linearGradient id={orbitGradBId} x1="28" y1="11" x2="4" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.14" />
            <stop offset="40%" stopColor="var(--cyber)" stopOpacity="0.92" />
            <stop offset="76%" stopColor="var(--brand-text)" stopOpacity="0.84" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.14" />
          </linearGradient>
          <linearGradient id={orbitGradCId} x1="16" y1="6" x2="16" y2="26" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.16" />
            <stop offset="45%" stopColor="var(--ion)" stopOpacity="0.74" />
            <stop offset="75%" stopColor="var(--cyber)" stopOpacity="0.68" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.14" />
          </linearGradient>
          <radialGradient id={haloGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.46" />
            <stop offset="40%" stopColor="var(--brand)" stopOpacity="0.24" />
            <stop offset="74%" stopColor="var(--ion)" stopOpacity="0.08" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={coreCoronaId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="0.96" />
            <stop offset="40%" stopColor="var(--cyber)" stopOpacity="0.72" />
            <stop offset="74%" stopColor="var(--brand)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={coreStarId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="1" />
            <stop offset="46%" stopColor="var(--cyber)" stopOpacity="0.96" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.9" />
          </radialGradient>
          <radialGradient id={sparkGlowId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="1" />
            <stop offset="45%" stopColor="var(--cyber)" stopOpacity="0.88" />
            <stop offset="100%" stopColor="var(--cyber)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Ambient iridescent plasma field */}
        <circle cx="16" cy="16" r="14.6" fill={`url(#${haloGradId})`} className="pixel-loader-halo" />

        {/* Dual staggered expanding resonance ripples */}
        <circle
          cx="16"
          cy="16"
          r="12.4"
          stroke="var(--cyber)"
          strokeWidth={small ? 0.9 : 0.8}
          className="pixel-loader-ripple"
        />
        <circle
          cx="16"
          cy="16"
          r="12.4"
          stroke="var(--brand)"
          strokeWidth={small ? 0.85 : 0.75}
          className="pixel-loader-ripple-b"
        />

        {/* Delicate optical containment rim */}
        <circle
          cx="16"
          cy="16"
          r="12.4"
          stroke="var(--brand)"
          strokeWidth="0.6"
          strokeOpacity="0.24"
        />

        {/* Luminous twin opposing outer photonic comet arcs */}
        <g className="pixel-loader-ring">
          <path
            d="M 5.8 9.2 A 12.4 12.4 0 0 1 25.5 8.0"
            stroke={`url(#${ringGradId})`}
            strokeWidth={small ? 1.55 : 1.4}
            strokeLinecap="round"
          />
          <path
            d="M 26.2 22.8 A 12.4 12.4 0 0 1 6.5 24.0"
            stroke={`url(#${orbitGradBId})`}
            strokeWidth={small ? 1.35 : 1.2}
            strokeLinecap="round"
            strokeOpacity="0.88"
          />
        </g>

        {/* Three non-commensurate smooth 3D-precessing gyroscopic orbital shells */}
        <g className="pixel-loader-orbit-a">
          <ellipse
            cx="16"
            cy="16"
            rx="11.0"
            ry="4.2"
            transform="rotate(-32 16 16)"
            stroke={`url(#${orbitGradAId})`}
            strokeWidth={small ? 1.25 : 1.15}
            strokeLinecap="round"
          />
        </g>
        <g className="pixel-loader-orbit-b">
          <ellipse
            cx="16"
            cy="16"
            rx="11.0"
            ry="4.2"
            transform="rotate(32 16 16)"
            stroke={`url(#${orbitGradBId})`}
            strokeWidth={small ? 1.25 : 1.15}
            strokeLinecap="round"
          />
        </g>
        <g className="pixel-loader-orbit-c">
          <ellipse
            cx="16"
            cy="16"
            rx="9.4"
            ry="3.6"
            transform="rotate(86 16 16)"
            stroke={`url(#${orbitGradCId})`}
            strokeWidth={small ? 1.05 : 0.95}
            strokeLinecap="round"
          />
        </g>

        {/* Outer parallax photonic comet (distinct outer orbit r=14.1, zero collision with inner ring) */}
        <g className="pixel-loader-satellite">
          <path
            d="M 4.4 8.2 A 14.1 14.1 0 0 1 16 1.9"
            stroke={`url(#${arcTailGradId})`}
            strokeWidth={small ? 1.45 : 1.3}
            strokeLinecap="round"
          />
          <circle cx="16" cy="1.9" r={small ? 2.7 : 2.5} fill={`url(#${sparkGlowId})`} />
          <circle cx="16" cy="1.9" r={small ? 1.15 : 1.05} fill="var(--orb-core-hi)" />
        </g>

        {/* Counter-orbiting inner emerald-aqua photonic comet */}
        <g className="pixel-loader-satellite-b">
          <path
            d="M 22.8 11.4 A 8.2 8.2 0 0 0 16 7.8"
            stroke={`url(#${innerTailGradId})`}
            strokeWidth={small ? 1.25 : 1.1}
            strokeLinecap="round"
          />
          <circle cx="16" cy="7.8" r={small ? 1.9 : 1.75} fill={`url(#${sparkGlowId})`} opacity="0.92" />
          <circle cx="16" cy="7.8" r={small ? 0.9 : 0.85} fill="var(--orb-core-hi)" />
        </g>

        {/* Third subtle iridescent harmonic glint */}
        <g className="pixel-loader-satellite-c">
          <circle cx="25.2" cy="21.4" r={small ? 1.45 : 1.3} fill="var(--ion)" opacity="0.45" />
          <circle cx="25.2" cy="21.4" r={small ? 0.7 : 0.65} fill="var(--orb-core-hi)" opacity="0.92" />
        </g>

        {/* Symmetrical incandescent faceted singularity core */}
        <g className="pixel-loader-core">
          <circle cx="16" cy="16" r="5.4" fill={`url(#${coreCoronaId})`} />
          <path
            d="M16 10.6 Q17.1 14.9 21.4 16 Q17.1 17.1 16 21.4 Q14.9 17.1 10.6 16 Q14.9 14.9 16 10.6 Z"
            fill={`url(#${coreStarId})`}
          />
          <circle cx="16" cy="16" r={small ? 1.65 : 1.5} fill="var(--orb-core-hi)" fillOpacity="0.98" />
        </g>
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
    if (timestamp - lastAnimationMsRef.current < DIGIT_COOLDOWN_MS) {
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
  }, [value]);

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
 * Transitions between icon glyphs with a brief scale and blur dissolve unless
 * reduced motion is requested.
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
  const prefersReducedMotion = useReducedMotion();

  return (
    <span className={cn("relative inline-grid shrink-0 place-items-center", className)}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          aria-hidden="true"
          initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.4, filter: "blur(6px)" }}
          animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
          exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.4, filter: "blur(6px)" }}
          transition={{ duration: 0.18, ease: COLLAPSE_EASE }}
          className="col-start-1 row-start-1 inline-flex items-center justify-center"
        >
          {children}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
