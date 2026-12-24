import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from "react";
import { getRenderCapabilities } from "./capabilities.js";
import { drawSynapticField2D, type SynapticConduitItem, type SynapticConvergenceSpec, type SynapticFaultLineItem, type SynapticNodeItem } from "./opticalField.js";
import { ProceduralCanvas, type ProceduralCanvasControl, type ProceduralCanvasFrame } from "./ProceduralCanvas.js";
import { SynapticDynamics, type PulseOptions } from "./photon/dynamics.js";
import { readPalette } from "./photon/palette.js";
import { photonStage } from "./photon/stage.js";
import { paintSynapticField, type FieldCard } from "./photon/synaptic.js";

/** What a synaptic field shows now. Positions are css px inside the element the field covers. */
export interface SynapticFieldModel {
  readonly conduits: readonly SynapticConduitItem[];
  readonly nodes?: readonly SynapticNodeItem[];
  readonly faultLines?: readonly SynapticFaultLineItem[];
  readonly harborAlert?: boolean;
  readonly convergence?: SynapticConvergenceSpec | null;
  readonly convergenceCard?: FieldCard | null;
  readonly converging?: boolean;
  readonly cards?: readonly FieldCard[];
  /** False once what is shown is over: whatever it ended on is drawn, and nothing in it moves. */
  readonly live?: boolean;
}

export interface SynapticFieldHandle {
  /** Takes the topology as it is now; what is new grows in, what is gone fades out. */
  sync(model: SynapticFieldModel): void;
  /** Sends one spike along a conduit, for something that happened. */
  pulse(conduitId: string, energy: number, options?: PulseOptions): void;
  /** Lights one port in place. */
  charge(portId: string, energy: number): void;
}

export interface SynapticFieldProps {
  readonly label?: string;
  /** How far the canvas reaches past its element on every side, so light is not cut off at the edge. */
  readonly bleed?: number;
  readonly lattice?: boolean;
  /** Draw what is there at the start in, rather than showing it already grown. */
  readonly grow?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

const EMPTY: SynapticFieldModel = { conduits: [] };
/** With nothing in flight the light only drifts, which half the frames show as well. */
const DRIFT_INTERVAL_MS = 31;

/**
 * The light behind (and falling on) a set of cards: conduits, ports, spikes, fault lines and the convergence outline.
 * It draws on the GPU where there is one and on Canvas2D otherwise, in the same language, and stops drawing when nothing
 * is open or moving. It is `pointer-events: none` and sits above the cards, which are cut out of it.
 */
export const SynapticField = forwardRef<SynapticFieldHandle, SynapticFieldProps>(function SynapticField(
  { label, bleed = 0, lattice = false, grow = false, className, testId },
  ref,
) {
  const control = useRef<ProceduralCanvasControl>(null);
  const model = useRef<SynapticFieldModel>(EMPTY);
  const dynamics = useRef<SynapticDynamics | null>(null);
  const lastDraw = useRef(0);
  const dirty = useRef(true);

  const field = () => (dynamics.current ??= new SynapticDynamics(readPalette()));

  useImperativeHandle(
    ref,
    () => ({
      sync: (next) => {
        model.current = next;
        field().sync(next, { grow });
        dirty.current = true;
        control.current?.wake();
      },
      pulse: (id, energy, options) => {
        // With motion reduced nothing travels: the state the event leaves behind is drawn by the next sync.
        if (getRenderCapabilities().reducedMotion) return;
        if (field().pulse(id, energy, options)) control.current?.wake();
      },
      charge: (id, energy) => {
        if (getRenderCapabilities().reducedMotion) return;
        field().charge(id, energy);
        control.current?.wake();
      },
    }),
    [grow],
  );

  // The theme's light is different light: read it again and draw once.
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return undefined;
    const observer = new MutationObserver(() => {
      dirty.current = true;
      control.current?.wake();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  const draw = useCallback(
    (ctx: CanvasRenderingContext2D, frame: ProceduralCanvasFrame): boolean => {
      const d = field();
      const shown = model.current;
      const palette = readPalette();
      d.setPalette(palette);
      const reduced = frame.reducedMotion;
      if (reduced) d.settle();
      else if (!dirty.current && !d.busy && frame.now - lastDraw.current < DRIFT_INTERVAL_MS) return true;
      else d.step(lastDraw.current > 0 ? Math.min(64, frame.now - lastDraw.current) : frame.dt);
      lastDraw.current = frame.now;
      dirty.current = false;

      const painted =
        frame.tier !== "static" &&
        !frame.forcedColors &&
        paintSynapticField(ctx, {
          width: frame.width,
          height: frame.height,
          dpr: frame.dpr,
          backingWidth: frame.backingWidth,
          backingHeight: frame.backingHeight,
          timeSec: frame.now / 1000,
          still: reduced || !shown.live,
          dynamics: d,
          palette,
          ...(shown.faultLines ? { faultLines: shown.faultLines } : {}),
          convergence: shown.convergence ?? null,
          convergenceCard: shown.convergenceCard ?? null,
          converging: Boolean(shown.converging),
          harborAlert: Boolean(shown.harborAlert),
          cards: shown.cards ?? [],
          lattice,
          origin: { x: bleed, y: bleed },
        });
      if (!painted) {
        drawSynapticField2D(ctx, {
          width: frame.width,
          height: frame.height,
          timeSec: frame.now / 1000,
          conduits: [...d.conduits.values()].map((c) => ({
            ...c.item,
            grown: c.grow,
            spikes: c.spikes.filter((s) => s.at >= 0).map((s) => ({ t: s.at / c.length, energy: s.energy, reverse: s.reverse })),
          })),
          nodes: [...d.ports.values()].map((p) => ({ ...p.item, charge: p.charge, ...(p.item.halo === undefined ? { halo: !p.item.quiet } : {}) })),
          ...(shown.faultLines && shown.faultLines.length > 0 ? { faultLines: shown.faultLines } : {}),
          harborAlert: Boolean(shown.harborAlert),
          convergence: shown.convergence ?? null,
          cards: shown.cards ?? [],
          origin: { x: bleed, y: bleed },
          darkTheme: palette.dark,
          reducedMotion: reduced || !shown.live,
          showGrid: lattice,
          quality: frame.quality,
        });
      }
      const unrest = Boolean(shown.live) && (Boolean(shown.harborAlert) || (shown.faultLines?.length ?? 0) > 0 || Boolean(shown.converging));
      // A program that is still compiling must be asked again, or the 2D frame would stay.
      return !d.quiet || unrest || (!painted && photonStage.compiling);
    },
    [bleed, lattice],
  );

  return (
    <ProceduralCanvas
      controlRef={control}
      prefer2D
      active
      priority={1}
      {...(label ? { label } : {})}
      {...(testId ? { testId } : {})}
      onDrawCanvas2D={draw}
      className={className ?? "pointer-events-none absolute"}
      style={{ left: -bleed, top: -bleed, width: `calc(100% + ${bleed * 2}px)`, height: `calc(100% + ${bleed * 2}px)` }}
    />
  );
});
