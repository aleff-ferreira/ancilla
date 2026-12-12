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
 * Ancilla Synaptic Transistor Neural Orb: a living hexagonal silicon-neural processor core
 * with branching dendritic-PCB synaptic pathways, polyrhythmic firing action potentials,
 * igniting peripheral transistor pads, counter-flowing perimeter current traces, and an
 * incandescent chamfered CMOS-soma nucleus. Zero atom-model ellipses.
 */
const SYNAPSE_ARMS = [
  {
    id: "0",
    d: "M 16 11.8 C 16 9.3, 14.3 7.5, 16 3.2",
    tx: 16,
    ty: 3.2,
    dur: "1.45s",
    begin: "0s",
    inward: false,
    tone: "cyber" as const,
  },
  {
    id: "1",
    d: "M 19.6 13.9 C 21.8 12.6, 23.1 10.6, 27.1 9.6",
    tx: 27.1,
    ty: 9.6,
    dur: "1.82s",
    begin: "0.34s",
    inward: false,
    tone: "brand" as const,
  },
  {
    id: "2",
    d: "M 19.6 18.1 C 21.9 19.4, 23.8 19.9, 27.1 22.4",
    tx: 27.1,
    ty: 22.4,
    dur: "2.18s",
    begin: "0.68s",
    inward: true,
    tone: "ion" as const,
  },
  {
    id: "3",
    d: "M 16 20.2 C 16 22.7, 17.7 24.5, 16 28.8",
    tx: 16,
    ty: 28.8,
    dur: "1.62s",
    begin: "0.96s",
    inward: false,
    tone: "cyber" as const,
  },
  {
    id: "4",
    d: "M 12.4 18.1 C 10.2 19.4, 8.9 21.4, 4.9 22.4",
    tx: 4.9,
    ty: 22.4,
    dur: "1.98s",
    begin: "0.52s",
    inward: false,
    tone: "brand" as const,
  },
  {
    id: "5",
    d: "M 12.4 13.9 C 10.1 12.6, 8.2 12.1, 4.9 9.6",
    tx: 4.9,
    ty: 9.6,
    dur: "2.34s",
    begin: "1.22s",
    inward: true,
    tone: "ion" as const,
  },
] as const;

const HEX_DIE_PATH = "M 16 3.2 L 27.1 9.6 L 27.1 22.4 L 16 28.8 L 4.9 22.4 L 4.9 9.6 Z";
const HEX_RIPPLE_PATH = "M 16 5.2 L 25.4 10.6 L 25.4 21.4 L 16 26.8 L 6.6 21.4 L 6.6 10.6 Z";
const INNER_GATE_LATTICE = "M 16 8.2 L 22.8 12.1 L 22.8 19.9 L 16 23.8 L 9.2 19.9 L 9.2 12.1 Z";
const SOMA_COLLAR_PATH = "M 16 11.1 L 19.5 12.5 L 20.9 16 L 19.5 19.5 L 16 20.9 L 12.5 19.5 L 11.1 16 L 12.5 12.5 Z";
const SOMA_CORE_PATH = "M 16 12.5 L 19.5 16 L 16 19.5 L 12.5 16 Z";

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
  const ringRevGradId = `ancilla-pl-gr-${uid}`;
  const traceGradCyberId = `ancilla-pl-tc-${uid}`;
  const traceGradBrandId = `ancilla-pl-tb-${uid}`;
  const traceGradIonId = `ancilla-pl-ti-${uid}`;
  const haloGradId = `ancilla-pl-h-${uid}`;
  const coreCoronaId = `ancilla-pl-c-${uid}`;
  const coreStarId = `ancilla-pl-st-${uid}`;
  const sparkGlowId = `ancilla-pl-s-${uid}`;
  const sizeClass = small ? "size-[15px]" : "size-[19px]";

  const toneGradient = (tone: "cyber" | "brand" | "ion"): string =>
    tone === "brand" ? `url(#${traceGradBrandId})` : tone === "ion" ? `url(#${traceGradIonId})` : `url(#${traceGradCyberId})`;
  const toneColor = (tone: "cyber" | "brand" | "ion"): string =>
    tone === "brand" ? "var(--brand)" : tone === "ion" ? "var(--ion)" : "var(--cyber)";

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
          <linearGradient id={ringGradId} x1="4" y1="3" x2="28" y2="29" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.95" />
            <stop offset="52%" stopColor="var(--cyber)" stopOpacity="1" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="0.95" />
          </linearGradient>
          <linearGradient id={ringRevGradId} x1="28" y1="4" x2="4" y2="28" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--ion)" stopOpacity="0.88" />
            <stop offset="50%" stopColor="var(--cyber)" stopOpacity="0.95" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.85" />
          </linearGradient>
          <linearGradient id={traceGradCyberId} x1="16" y1="16" x2="16" y2="2" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.95" />
            <stop offset="58%" stopColor="var(--cyber)" stopOpacity="1" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="1" />
          </linearGradient>
          <linearGradient id={traceGradBrandId} x1="4" y1="16" x2="28" y2="16" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.92" />
            <stop offset="50%" stopColor="var(--cyber)" stopOpacity="0.98" />
            <stop offset="100%" stopColor="var(--brand-text)" stopOpacity="0.95" />
          </linearGradient>
          <linearGradient id={traceGradIonId} x1="4" y1="9" x2="28" y2="23" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--ion)" stopOpacity="0.92" />
            <stop offset="52%" stopColor="var(--cyber)" stopOpacity="0.96" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.9" />
          </linearGradient>
          <radialGradient id={haloGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.44" />
            <stop offset="44%" stopColor="var(--brand)" stopOpacity="0.24" />
            <stop offset="76%" stopColor="var(--ion)" stopOpacity="0.09" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={coreCoronaId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="0.96" />
            <stop offset="42%" stopColor="var(--cyber)" stopOpacity="0.72" />
            <stop offset="76%" stopColor="var(--brand)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={coreStarId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="1" />
            <stop offset="48%" stopColor="var(--cyber)" stopOpacity="0.96" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.94" />
          </radialGradient>
          <radialGradient id={sparkGlowId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="1" />
            <stop offset="48%" stopColor="var(--cyber)" stopOpacity="0.9" />
            <stop offset="100%" stopColor="var(--cyber)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Ambient bio-silicon luminescence field */}
        <circle cx="16" cy="16" r="15" fill={`url(#${haloGradId})`} className="pixel-loader-halo" />

        {/* Dual staggered hexagonal action-potential wavefronts */}
        <path
          d={HEX_RIPPLE_PATH}
          stroke="var(--cyber)"
          strokeWidth={small ? 0.9 : 0.8}
          strokeLinejoin="round"
          className="pixel-loader-ripple"
        />
        <path
          d={HEX_RIPPLE_PATH}
          stroke="var(--brand)"
          strokeWidth={small ? 0.85 : 0.75}
          strokeLinejoin="round"
          className="pixel-loader-ripple-b"
        />

        {/* Silicon die transistor perimeter frame + counter-flowing bus currents */}
        <g className="pixel-loader-ring">
          <path
            d={HEX_DIE_PATH}
            stroke="var(--brand)"
            strokeWidth={small ? 0.75 : 0.65}
            strokeOpacity="0.28"
            strokeLinejoin="round"
          />
          <path
            d={HEX_DIE_PATH}
            stroke={`url(#${ringGradId})`}
            strokeWidth={small ? 1.35 : 1.2}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="pixel-loader-perim-cw"
          />
          <path
            d={HEX_DIE_PATH}
            stroke={`url(#${ringRevGradId})`}
            strokeWidth={small ? 1.05 : 0.95}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity="0.82"
            className="pixel-loader-perim-ccw"
          />
        </g>

        {/* Inner micro-transistor gate coupling lattice */}
        <path
          d={INNER_GATE_LATTICE}
          stroke="var(--cyber)"
          strokeWidth={small ? 0.6 : 0.55}
          strokeOpacity="0.22"
          strokeDasharray="1.8 2.4"
          strokeLinejoin="round"
          className="pixel-loader-lattice"
        />

        {/* Six branching dendritic-transistor synaptic pathways + polyrhythmic discharge waves */}
        <g className="pixel-loader-synapse-net">
          {SYNAPSE_ARMS.map((arm) => (
            <g key={arm.id}>
              <path
                d={arm.d}
                stroke={toneColor(arm.tone)}
                strokeWidth={small ? 0.95 : 0.85}
                strokeOpacity="0.28"
                strokeLinecap="round"
              />
              <path
                d={arm.d}
                stroke={toneGradient(arm.tone)}
                strokeWidth={small ? 1.35 : 1.2}
                strokeLinecap="round"
                className={`pixel-loader-trace pixel-loader-trace-${arm.id}`}
              />
            </g>
          ))}
        </g>

        {/* Blazing action-potential charge packets zipping along synaptic pathways */}
        <g className="pixel-loader-impulses">
          {SYNAPSE_ARMS.map((arm) => (
            <circle
              key={`imp-${arm.id}`}
              r={small ? 1.55 : 1.45}
              fill="var(--orb-core-hi)"
              stroke={toneColor(arm.tone)}
              strokeWidth={small ? 0.85 : 0.75}
              opacity="0"
              className="pixel-loader-impulse"
            >
              <animateMotion
                dur={arm.dur}
                begin={arm.begin}
                repeatCount="indefinite"
                calcMode="linear"
                keyPoints={arm.inward ? "1;0" : "0;1"}
                keyTimes="0;1"
                path={arm.d}
              />
              <animate
                attributeName="opacity"
                values="0;1;1;0"
                keyTimes="0;0.14;0.84;1"
                dur={arm.dur}
                begin={arm.begin}
                repeatCount="indefinite"
              />
            </circle>
          ))}
        </g>

        {/* Six peripheral synaptic terminal boutons / transistor gate contact pads */}
        <g className="pixel-loader-terminals">
          {SYNAPSE_ARMS.map((arm) => (
            <g key={`term-${arm.id}`} className={`pixel-loader-terminal pixel-loader-node-${arm.id}`}>
              <circle cx={arm.tx} cy={arm.ty} r={small ? 2.4 : 2.2} fill={`url(#${sparkGlowId})`} opacity="0.68" />
              <circle
                cx={arm.tx}
                cy={arm.ty}
                r={small ? 1.25 : 1.1}
                fill={toneColor(arm.tone)}
                stroke="var(--orb-core-hi)"
                strokeWidth="0.45"
              />
            </g>
          ))}
        </g>

        {/* Central chamfered CMOS Transistor Gate / Neural Soma Core */}
        <g className="pixel-loader-core">
          <circle cx="16" cy="16" r="5.6" fill={`url(#${coreCoronaId})`} />
          <path
            d={SOMA_COLLAR_PATH}
            fill="var(--bg-raised)"
            fillOpacity="0.42"
            stroke={`url(#${ringGradId})`}
            strokeWidth={small ? 1.05 : 0.95}
            strokeLinejoin="round"
            className="pixel-loader-gate"
          />
          <path
            d={SOMA_CORE_PATH}
            fill={`url(#${coreStarId})`}
          />
          <circle cx="16" cy="16" r={small ? 1.55 : 1.4} fill="var(--orb-core-hi)" fillOpacity="0.98" />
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
