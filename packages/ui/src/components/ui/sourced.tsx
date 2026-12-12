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
 * Ancilla Synaptic Transistor Neural Orb: a living hexagonal CMOS silicon-neural processor die
 * with mathematically seamless pathLength=100 counter-flowing perimeter buses, 6 branching
 * dendritic-transistor axonal pathways with midpoint gate vias, an inner synaptic crossbar
 * lattice, bidirectional <animateMotion> action-potential charge packets, arrival-synchronized
 * igniting synaptic terminal boutons, and an incandescent diamond CMOS-soma core.
 * Zero atom-model ellipses.
 */
const SYNAPSE_ARMS = [
  {
    id: "0",
    d: "M 16 11.4 C 16 9.1, 14.5 7.4, 16 3.2",
    branch: "M 15.4 7.7 L 18.6 6.2",
    gateX: 15.4,
    gateY: 7.7,
    tx: 16,
    ty: 3.2,
    dur: "1.48s",
    begin: "0s",
    inward: false,
    tone: "cyber" as const,
  },
  {
    id: "1",
    d: "M 19.9 13.7 C 21.9 12.6, 23.2 10.6, 27.1 9.6",
    branch: "M 22.8 11.5 L 24.4 14.4",
    gateX: 22.8,
    gateY: 11.5,
    tx: 27.1,
    ty: 9.6,
    dur: "1.78s",
    begin: "0.32s",
    inward: false,
    tone: "brand" as const,
  },
  {
    id: "2",
    d: "M 19.9 18.3 C 21.9 19.4, 23.7 19.8, 27.1 22.4",
    branch: "M 22.9 19.8 L 21.3 22.6",
    gateX: 22.9,
    gateY: 19.8,
    tx: 27.1,
    ty: 22.4,
    dur: "2.12s",
    begin: "0.64s",
    inward: true,
    tone: "ion" as const,
  },
  {
    id: "3",
    d: "M 16 20.6 C 16 22.9, 17.5 24.6, 16 28.8",
    branch: "M 16.6 24.3 L 13.4 25.8",
    gateX: 16.6,
    gateY: 24.3,
    tx: 16,
    ty: 28.8,
    dur: "1.64s",
    begin: "0.94s",
    inward: false,
    tone: "cyber" as const,
  },
  {
    id: "4",
    d: "M 12.1 18.3 C 10.1 19.4, 8.8 21.4, 4.9 22.4",
    branch: "M 9.2 20.5 L 7.6 17.6",
    gateX: 9.2,
    gateY: 20.5,
    tx: 4.9,
    ty: 22.4,
    dur: "1.94s",
    begin: "0.48s",
    inward: false,
    tone: "brand" as const,
  },
  {
    id: "5",
    d: "M 12.1 13.7 C 10.1 12.6, 8.3 12.2, 4.9 9.6",
    branch: "M 9.1 12.2 L 10.7 9.4",
    gateX: 9.1,
    gateY: 12.2,
    tx: 4.9,
    ty: 9.6,
    dur: "2.26s",
    begin: "1.18s",
    inward: true,
    tone: "ion" as const,
  },
] as const;

const HEX_DIE_PATH = "M 16 3.2 L 27.1 9.6 L 27.1 22.4 L 16 28.8 L 4.9 22.4 L 4.9 9.6 Z";
const HEX_RIPPLE_PATH = "M 16 5.2 L 25.4 10.6 L 25.4 21.4 L 16 26.8 L 6.6 21.4 L 6.6 10.6 Z";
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
          {/* Centered radial soma-to-synapse gradients ensure every arm direction receives full spectral richness */}
          <radialGradient id={traceGradCyberId} cx="16" cy="16" r="14" gradientUnits="userSpaceOnUse">
            <stop offset="22%" stopColor="var(--brand)" stopOpacity="0.95" />
            <stop offset="68%" stopColor="var(--cyber)" stopOpacity="1" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="1" />
          </radialGradient>
          <radialGradient id={traceGradBrandId} cx="16" cy="16" r="14" gradientUnits="userSpaceOnUse">
            <stop offset="22%" stopColor="var(--cyber)" stopOpacity="0.96" />
            <stop offset="68%" stopColor="var(--brand)" stopOpacity="1" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="0.96" />
          </radialGradient>
          <radialGradient id={traceGradIonId} cx="16" cy="16" r="14" gradientUnits="userSpaceOnUse">
            <stop offset="24%" stopColor="var(--cyber)" stopOpacity="0.95" />
            <stop offset="70%" stopColor="var(--ion)" stopOpacity="0.98" />
            <stop offset="100%" stopColor="var(--orbit-crest)" stopOpacity="0.94" />
          </radialGradient>
          <radialGradient id={haloGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.4" />
            <stop offset="46%" stopColor="var(--brand)" stopOpacity="0.2" />
            <stop offset="78%" stopColor="var(--ion)" stopOpacity="0.07" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={coreCoronaId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="0.94" />
            <stop offset="44%" stopColor="var(--cyber)" stopOpacity="0.68" />
            <stop offset="78%" stopColor="var(--brand)" stopOpacity="0.24" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={coreStarId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="1" />
            <stop offset="48%" stopColor="var(--cyber)" stopOpacity="0.96" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.94" />
          </radialGradient>
          <radialGradient id={sparkGlowId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--orb-core-hi)" stopOpacity="0.96" />
            <stop offset="48%" stopColor="var(--cyber)" stopOpacity="0.82" />
            <stop offset="100%" stopColor="var(--cyber)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Ambient bio-silicon luminescence field */}
        <circle cx="16" cy="16" r="14.8" fill={`url(#${haloGradId})`} className="pixel-loader-halo" />

        {/* Dual staggered hexagonal action-potential wavefronts */}
        <path
          d={HEX_RIPPLE_PATH}
          stroke="var(--cyber)"
          strokeWidth={small ? 0.85 : 0.72}
          strokeLinejoin="round"
          className="pixel-loader-ripple"
        />
        <path
          d={HEX_RIPPLE_PATH}
          stroke="var(--brand)"
          strokeWidth={small ? 0.8 : 0.68}
          strokeLinejoin="round"
          className="pixel-loader-ripple-b"
        />

        {/* Silicon die transistor perimeter frame + mathematically seamless pathLength=100 counter-flowing buses */}
        <g className="pixel-loader-ring">
          <path
            d={HEX_DIE_PATH}
            stroke="var(--brand)"
            strokeWidth={small ? 0.7 : 0.6}
            strokeOpacity="0.26"
            strokeLinejoin="round"
          />
          <path
            d={HEX_DIE_PATH}
            pathLength={100}
            stroke={`url(#${ringGradId})`}
            strokeWidth={small ? 1.15 : 1.05}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="pixel-loader-perim-cw"
          />
          <path
            d={HEX_DIE_PATH}
            pathLength={100}
            stroke={`url(#${ringRevGradId})`}
            strokeWidth={small ? 0.9 : 0.82}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity="0.76"
            className="pixel-loader-perim-ccw"
          />
        </g>

        {/* Inner synaptic crossbar / micro-transistor gate coupling lattice */}
        <path
          d={INNER_GATE_LATTICE}
          pathLength={100}
          stroke="var(--cyber)"
          strokeWidth={small ? 0.62 : 0.55}
          strokeOpacity="0.28"
          strokeDasharray="6 10.667"
          strokeLinejoin="round"
          className="pixel-loader-lattice"
        />

        {/* Six branching dendritic-transistor synaptic pathways + midpoint micro-transistor vias */}
        <g className="pixel-loader-synapse-net">
          {SYNAPSE_ARMS.map((arm) => (
            <g key={arm.id}>
              {/* Secondary dendritic silicon micro-branch */}
              <path
                d={arm.branch}
                stroke={toneColor(arm.tone)}
                strokeWidth={small ? 0.65 : 0.55}
                strokeOpacity="0.3"
                strokeLinecap="round"
              />
              {/* Base axonal substrate */}
              <path
                d={arm.d}
                stroke={toneColor(arm.tone)}
                strokeWidth={small ? 0.9 : 0.8}
                strokeOpacity="0.26"
                strokeLinecap="round"
              />
              {/* Seamless pathLength=100 traveling axonal discharge wave */}
              <path
                d={arm.d}
                pathLength={100}
                stroke={toneGradient(arm.tone)}
                strokeWidth={small ? 1.25 : 1.12}
                strokeLinecap="round"
                className={`pixel-loader-trace pixel-loader-trace-${arm.id}`}
              />
              {/* Miniature transistor gate switching via along the dendrite */}
              <rect
                x={arm.gateX - 0.85}
                y={arm.gateY - 0.85}
                width="1.7"
                height="1.7"
                rx="0.3"
                transform={`rotate(45 ${arm.gateX} ${arm.gateY})`}
                fill="var(--bg-raised)"
                stroke={toneColor(arm.tone)}
                strokeWidth="0.55"
                opacity="0.82"
              />
            </g>
          ))}
        </g>

        {/* Blazing action-potential charge packets zipping along synaptic pathways */}
        <g className="pixel-loader-impulses">
          {SYNAPSE_ARMS.map((arm) => (
            <circle
              key={`imp-${arm.id}`}
              r={small ? 1.4 : 1.3}
              fill="var(--orb-core-hi)"
              stroke={toneColor(arm.tone)}
              strokeWidth={small ? 0.8 : 0.72}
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
                keyTimes="0;0.12;0.84;1"
                dur={arm.dur}
                begin={arm.begin}
                repeatCount="indefinite"
              />
            </circle>
          ))}
        </g>

        {/* Six peripheral synaptic terminal boutons synchronized to ignite on action-potential impact */}
        <g className="pixel-loader-terminals">
          {SYNAPSE_ARMS.map((arm) => (
            <g key={`term-${arm.id}`} className={`pixel-loader-terminal pixel-loader-node-${arm.id}`}>
              <circle
                cx={arm.tx}
                cy={arm.ty}
                r={small ? 2.1 : 1.95}
                fill={`url(#${sparkGlowId})`}
                opacity="0.45"
              >
                <animate
                  attributeName="r"
                  values={arm.inward ? "2.6;1.5;1.6;2.6" : "1.5;1.7;2.8;1.5"}
                  keyTimes={arm.inward ? "0;0.24;0.82;1" : "0;0.74;0.9;1"}
                  dur={arm.dur}
                  begin={arm.begin}
                  repeatCount="indefinite"
                />
                <animate
                  attributeName="opacity"
                  values={arm.inward ? "0.95;0.32;0.35;0.95" : "0.28;0.36;0.96;0.28"}
                  keyTimes={arm.inward ? "0;0.24;0.82;1" : "0;0.74;0.9;1"}
                  dur={arm.dur}
                  begin={arm.begin}
                  repeatCount="indefinite"
                />
              </circle>
              <circle
                cx={arm.tx}
                cy={arm.ty}
                r={small ? 1.15 : 1.02}
                fill={toneColor(arm.tone)}
                stroke="var(--orb-core-hi)"
                strokeWidth="0.45"
              />
            </g>
          ))}
        </g>

        {/* Central chamfered CMOS Transistor Gate / Neural Soma Core */}
        <g className="pixel-loader-core">
          <circle cx="16" cy="16" r="5.4" fill={`url(#${coreCoronaId})`} />
          <path
            d={SOMA_COLLAR_PATH}
            fill="var(--bg-raised)"
            fillOpacity="0.46"
            stroke={`url(#${ringGradId})`}
            strokeWidth={small ? 1.0 : 0.9}
            strokeLinejoin="round"
            className="pixel-loader-gate"
          />
          <path
            d={SOMA_CORE_PATH}
            fill={`url(#${coreStarId})`}
          />
          <circle cx="16" cy="16" r={small ? 1.45 : 1.3} fill="var(--orb-core-hi)" fillOpacity="0.98" />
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
