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
 * Ancilla Photonic Singularity Orb: multi-harmonic precessing gyroscope shells, expanding
 * resonance ripples, dual counter-orbiting photonic sparks with curved light trails, and
 * a living faceted crystal core harmonized with Ancilla's emerald-cyan luminescence.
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
  const orbitGradAId = `ancilla-pl-oa-${uid}`;
  const orbitGradBId = `ancilla-pl-ob-${uid}`;
  const haloGradId = `ancilla-pl-h-${uid}`;
  const coreCoronaId = `ancilla-pl-c-${uid}`;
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
          <linearGradient id={ringGradId} x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0" />
            <stop offset="38%" stopColor="var(--brand)" stopOpacity="0.88" />
            <stop offset="76%" stopColor="var(--cyber)" stopOpacity="0.98" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0.96" />
          </linearGradient>
          <linearGradient id={arcTailGradId} x1="6" y1="16" x2="16" y2="3" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0" />
            <stop offset="55%" stopColor="var(--cyber)" stopOpacity="0.72" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0.98" />
          </linearGradient>
          <linearGradient id={orbitGradAId} x1="4" y1="12" x2="28" y2="20" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.16" />
            <stop offset="45%" stopColor="var(--brand)" stopOpacity="0.85" />
            <stop offset="80%" stopColor="var(--cyber)" stopOpacity="0.92" />
            <stop offset="100%" stopColor="var(--brand-text)" stopOpacity="0.2" />
          </linearGradient>
          <linearGradient id={orbitGradBId} x1="28" y1="11" x2="4" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.15" />
            <stop offset="48%" stopColor="var(--cyber)" stopOpacity="0.9" />
            <stop offset="82%" stopColor="var(--brand-text)" stopOpacity="0.82" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.14" />
          </linearGradient>
          <radialGradient id={haloGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.46" />
            <stop offset="44%" stopColor="var(--brand)" stopOpacity="0.22" />
            <stop offset="78%" stopColor="var(--cyber)" stopOpacity="0.06" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={coreCoronaId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="42%" stopColor="var(--cyber-text)" stopOpacity="0.72" />
            <stop offset="76%" stopColor="var(--brand)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={sparkGlowId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
            <stop offset="45%" stopColor="var(--cyber-text)" stopOpacity="0.85" />
            <stop offset="100%" stopColor="var(--cyber)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Ambient iridescent nebula field */}
        <circle cx="16" cy="16" r="14.2" fill={`url(#${haloGradId})`} className="pixel-loader-halo" />

        {/* Staggered expanding resonance ripples */}
        <circle
          cx="16"
          cy="16"
          r="12.2"
          stroke="var(--cyber)"
          strokeWidth={small ? 0.9 : 0.8}
          className="pixel-loader-ripple"
        />
        <circle
          cx="16"
          cy="16"
          r="12.2"
          stroke="var(--brand)"
          strokeWidth={small ? 0.85 : 0.75}
          className="pixel-loader-ripple-b"
        />

        {/* Subtle containment rim */}
        <circle
          cx="16"
          cy="16"
          r="12.8"
          stroke="var(--brand)"
          strokeWidth="0.65"
          strokeOpacity="0.24"
        />

        {/* Luminous tapered outer photonic comet ring */}
        <g className="pixel-loader-ring">
          <path
            d="M 5.4 9.2 A 12.8 12.8 0 0 1 25.9 7.8"
            stroke={`url(#${ringGradId})`}
            strokeWidth={small ? 1.6 : 1.45}
            strokeLinecap="round"
          />
          <path
            d="M 26.6 22.8 A 12.8 12.8 0 0 1 6.4 24.4"
            stroke={`url(#${orbitGradBId})`}
            strokeWidth={small ? 1.35 : 1.2}
            strokeLinecap="round"
            strokeOpacity="0.85"
          />
        </g>

        {/* Three non-commensurate 3D precessing gyroscope orbital shells */}
        <g className="pixel-loader-orbit-a">
          <ellipse
            cx="16"
            cy="16"
            rx="11.6"
            ry="4.5"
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
            rx="11.6"
            ry="4.5"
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
            rx="9.6"
            ry="3.6"
            transform="rotate(90 16 16)"
            stroke="var(--ion)"
            strokeWidth={small ? 1.0 : 0.9}
            strokeOpacity="0.58"
            strokeDasharray="11 5 4 6"
            strokeLinecap="round"
          />
          {/* Orbital shimmer motes */}
          <circle cx="16" cy="6.4" r="0.7" fill="#ffffff" fillOpacity="0.88" />
          <circle cx="16" cy="25.6" r="0.6" fill="var(--cyber-text)" fillOpacity="0.82" />
        </g>

        {/* Primary orbiting photonic comet with curved luminance tail */}
        <g className="pixel-loader-satellite">
          <path
            d="M 5.6 9.8 A 12.8 12.8 0 0 1 16 3.2"
            stroke={`url(#${arcTailGradId})`}
            strokeWidth={small ? 1.55 : 1.4}
            strokeLinecap="round"
          />
          <circle cx="16" cy="3.2" r={small ? 2.8 : 2.6} fill={`url(#${sparkGlowId})`} />
          <circle cx="16" cy="3.2" r={small ? 1.2 : 1.1} fill="#ffffff" />
        </g>

        {/* Counter-orbiting inner emerald-violet micro-photon */}
        <g className="pixel-loader-satellite-b">
          <path
            d="M 22.8 11.4 A 8.2 8.2 0 0 0 16 7.8"
            stroke="var(--brand-text)"
            strokeWidth={small ? 1.25 : 1.1}
            strokeLinecap="round"
            strokeOpacity="0.82"
          />
          <circle cx="16" cy="7.8" r={small ? 1.9 : 1.75} fill={`url(#${sparkGlowId})`} opacity="0.92" />
          <circle cx="16" cy="7.8" r={small ? 0.9 : 0.85} fill="#ffffff" />
          <circle cx="10.2" cy="21.8" r="0.65" fill="var(--ion-text)" fillOpacity="0.85" />
        </g>

        {/* Living incandescent singularity core */}
        <g className="pixel-loader-core">
          <circle cx="16" cy="16" r="5.2" fill={`url(#${coreCoronaId})`} />
          <path
            d="M16 10.4 Q17.1 14.9 21.6 16 Q17.1 17.1 16 21.6 Q14.9 17.1 10.4 16 Q14.9 14.9 16 10.4 Z"
            fill={`url(#${ringGradId})`}
          />
          <circle cx="16" cy="16" r={small ? 1.7 : 1.55} fill="#ffffff" fillOpacity="0.98" />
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
