import { type JSX, useEffect, useRef } from "react";
import { cn } from "./primitives.js";

const CELL_PITCH = 4;
const PIXEL_DIMENSION = 2;
const MAX_DPR = 2;

/**
 * Deterministic hash generator for lattice coordinates in [0, 1).
 */
function hashCell(col: number, row: number, cycle = 0): number {
  const value = Math.sin(col * 127.1 + row * 311.7 + cycle * 74.7) * 43758.5453123;
  return value - Math.floor(value);
}

interface ScheduledSurface {
  isActive: () => boolean;
  draw: (elapsedSeconds: number) => void;
}

const scheduledSurfaces = new Set<ScheduledSurface>();
let sharedRafId = 0;

function tickCoordinator(timestampMs: number): void {
  sharedRafId = 0;
  const elapsedSeconds = timestampMs / 1000;
  let hasActive = false;

  for (const surface of scheduledSurfaces) {
    if (!surface.isActive()) continue;
    hasActive = true;
    surface.draw(elapsedSeconds);
  }

  if (hasActive && typeof requestAnimationFrame === "function") {
    sharedRafId = requestAnimationFrame(tickCoordinator);
  }
}

function syncCoordinator(): void {
  let anyActive = false;
  for (const surface of scheduledSurfaces) {
    if (surface.isActive()) {
      anyActive = true;
      break;
    }
  }

  if (anyActive) {
    if (sharedRafId === 0 && typeof requestAnimationFrame === "function") {
      sharedRafId = requestAnimationFrame(tickCoordinator);
    }
  } else if (sharedRafId !== 0 && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(sharedRafId);
    sharedRafId = 0;
  }
}

export interface PixelFlowProps {
  className?: string;
}

/**
 * Procedural photonic lattice background with smooth bioluminescent decay.
 * Routes through a visibility-, viewport-, and reduced-motion-gated RAF coordinator
 * so offscreen, hidden, and reduced-motion instances execute zero RAF callbacks.
 */
export function PixelFlow({ className }: PixelFlowProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }

    const motionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;

    let reducedMotion = motionQuery?.matches ?? false;
    let isIntersecting = typeof IntersectionObserver === "undefined";
    let isPageVisible = typeof document === "undefined" || document.visibilityState !== "hidden";
    let viewWidth = 0;
    let viewHeight = 0;
    let textColor = "";

    const updateDimensions = (): void => {
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const boundingBox = canvas.getBoundingClientRect();
      viewWidth = boundingBox.width;
      viewHeight = boundingBox.height;

      const backingW = Math.max(1, Math.round(viewWidth * dpr));
      const backingH = Math.max(1, Math.round(viewHeight * dpr));
      if (canvas.width !== backingW) canvas.width = backingW;
      if (canvas.height !== backingH) canvas.height = backingH;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      textColor = getComputedStyle(canvas).color;
    };

    const drawFrame = (elapsedSeconds: number): void => {
      if (viewWidth <= 0 || viewHeight <= 0) return;

      context.clearRect(0, 0, viewWidth, viewHeight);
      context.fillStyle = textColor;

      const columnCount = Math.floor(viewWidth / CELL_PITCH);
      const rowCount = Math.floor(viewHeight / CELL_PITCH);
      if (columnCount <= 0 || rowCount <= 0) return;

      const leftOffset = Math.floor((viewWidth - columnCount * CELL_PITCH) / 2);
      const topOffset = Math.floor((viewHeight - rowCount * CELL_PITCH) / 2);

      for (let c = 0; c < columnCount; c++) {
        const u = columnCount > 1 ? c / (columnCount - 1) : 1;
        const densityRamp = 0.14 + 0.86 * Math.pow(u, 1.4);
        const edgeFade = u * u * (3 - 2 * u);
        const primaryWave = 0.5 + 0.5 * Math.sin(u * 7.2 - elapsedSeconds * 1.15);
        const xPos = leftOffset + c * CELL_PITCH + 1;

        for (let r = 0; r < rowCount; r++) {
          const v = rowCount > 1 ? r / (rowCount - 1) : 0.5;
          const vEdge = Math.sin(v * Math.PI);
          const seed = hashCell(c, r);
          const speed = 0.42 + seed * 0.58;
          const cycleTime = elapsedSeconds * speed + seed * 11.7;
          const cycleIndex = Math.floor(cycleTime);
          const phase = cycleTime - cycleIndex;

          // Smooth bioluminescent impulse: fast rise then exponential photonic decay.
          const pulse =
            phase < 0.14
              ? phase / 0.14
              : Math.exp(-(phase - 0.14) * 3.6);

          const harmonic = 0.5 + 0.5 * Math.cos(u * 4.5 + v * 3.2 - elapsedSeconds * 0.72 + seed * 2.1);
          const threshold = Math.min(1, 0.08 + densityRamp * (0.42 + 0.42 * primaryWave + 0.16 * harmonic));
          const gate = hashCell(c, r, cycleIndex) < threshold ? 1 : 0.24;

          const baseLuminance = 0.05 + 0.1 * densityRamp;
          const activeLuminance = (0.28 + 0.62 * densityRamp) * pulse * gate;
          const alpha = edgeFade * (0.35 + 0.65 * vEdge) * (baseLuminance + activeLuminance);

          if (alpha <= 0.01) continue;
          context.globalAlpha = Math.min(1, alpha);
          context.fillRect(
            xPos,
            topOffset + r * CELL_PITCH + 1,
            PIXEL_DIMENSION,
            PIXEL_DIMENSION,
          );
        }
      }

      context.globalAlpha = 1;
    };

    const surface: ScheduledSurface = {
      isActive: () => !reducedMotion && isIntersecting && isPageVisible && viewWidth > 0 && viewHeight > 0,
      draw: drawFrame,
    };

    scheduledSurfaces.add(surface);
    updateDimensions();

    if (reducedMotion) {
      drawFrame(0);
    }
    syncCoordinator();

    const intersectionObserver =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              for (const entry of entries) {
                if (entry.target === canvas) {
                  isIntersecting = entry.isIntersecting;
                }
              }
              if (isIntersecting && reducedMotion) {
                drawFrame(0);
              }
              syncCoordinator();
            },
            { rootMargin: "64px" },
          )
        : null;
    intersectionObserver?.observe(canvas);

    const handleVisibilityChange = (): void => {
      isPageVisible = document.visibilityState !== "hidden";
      if (isPageVisible && reducedMotion) {
        drawFrame(0);
      }
      syncCoordinator();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const handleMotionChange = (evt: MediaQueryListEvent): void => {
      reducedMotion = evt.matches;
      if (reducedMotion) {
        drawFrame(0);
      }
      syncCoordinator();
    };
    motionQuery?.addEventListener?.("change", handleMotionChange);

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            updateDimensions();
            if (reducedMotion || !surface.isActive()) {
              drawFrame(0);
            }
            syncCoordinator();
          })
        : null;
    resizeObserver?.observe(canvas);

    const themeObserver = new MutationObserver(() => {
      textColor = getComputedStyle(canvas).color;
      if (reducedMotion || !surface.isActive()) {
        drawFrame(0);
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    return () => {
      scheduledSurfaces.delete(surface);
      syncCoordinator();
      intersectionObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      motionQuery?.removeEventListener?.("change", handleMotionChange);
      resizeObserver?.disconnect();
      themeObserver.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={cn("pointer-events-none block size-full", className)}
    />
  );
}
