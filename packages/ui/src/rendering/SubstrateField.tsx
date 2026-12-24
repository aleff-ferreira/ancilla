import { useEffect, useRef } from "react";
import { isDarkThemeActive } from "./ProceduralCanvas.js";
import { useRenderCapabilities } from "./capabilities.js";
import { linearToCss, readPalette } from "./photon/palette.js";
import { renderScheduler } from "./scheduler.js";
import { LATTICE_PITCH, LatticeWave, SUBSTRATE_TONES, subscribeSubstrate, type Excitation } from "./substrate.js";

export interface SubstrateFieldProps {
  /** Width of a column of text down the middle, css px: the lattice keeps low under what is being read. */
  readonly column?: number;
}

const SPRITE = 22;
/** How far two neighbours must both be lifted to be joined. */
const JOINED = 0.07;
/** What the pointer must land on to be felt: the surface itself, not something on it. */
const TAKEN = "button,a,input,textarea,select,summary,label,p,pre,code,li,h1,h2,h3,h4,table,canvas,img,video,[role],[tabindex],.composer-surface,.run-card,.request-card";

/**
 * Draws the waves of the lattice it lies on, over the dots the stylesheet draws. It listens for what happens on the page
 * and holds no canvas memory and asks for no frames until something does, nor once that has died away.
 */
export function SubstrateField({ column = 0 }: SubstrateFieldProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { reducedMotion, forcedColors, dpr } = useRenderCapabilities();
  const holds = !reducedMotion && !forcedColors;

  useEffect(() => {
    const canvas = ref.current;
    const surface = canvas?.parentElement;
    if (!canvas || !surface || !holds) return undefined;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    const scale = Math.min(2, dpr);
    let wave: LatticeWave | null = null;
    let strength = 1;
    let sprites: HTMLCanvasElement[] = [];
    let strokes: string[] = [];
    let width = 0;
    let height = 0;

    const release = () => {
      wave = null;
      sprites = [];
      canvas.width = 0;
      canvas.height = 0;
    };

    const prepare = (): LatticeWave => {
      width = surface.clientWidth;
      height = surface.clientHeight;
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      const palette = readPalette();
      strokes = SUBSTRATE_TONES.map((tone) => linearToCss(palette.tones[tone]));
      sprites = strokes.map((color) => {
        const sprite = document.createElement("canvas");
        sprite.width = sprite.height = Math.round(SPRITE * scale);
        const c = sprite.getContext("2d");
        if (c) {
          c.scale(scale, scale);
          const m = SPRITE / 2;
          const glow = c.createRadialGradient(m, m, 0, m, m, m);
          glow.addColorStop(0, color);
          glow.addColorStop(0.12, color);
          glow.addColorStop(0.2, `color-mix(in srgb, ${color} 34%, transparent)`);
          glow.addColorStop(0.5, `color-mix(in srgb, ${color} 9%, transparent)`);
          glow.addColorStop(1, "transparent");
          c.fillStyle = glow;
          c.fillRect(0, 0, SPRITE, SPRITE);
        }
        return sprite;
      });
      // Ink on a pale page is read as a mark where light in the dark is read as a glow, so it takes less of it to be seen.
      strength = isDarkThemeActive() ? 1 : 0.55;
      return new LatticeWave(width, height);
    };

    const task = renderScheduler.register({
      element: surface,
      priority: 0,
      active: false,
      onFrame: (dt) => {
        if (!wave) {
          task.setActive(false);
          return;
        }
        wave.step(Math.min(0.05, dt / 1000));
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.clearRect(0, 0, width, height);
        if (wave.quiet) {
          release();
          task.setActive(false);
          return;
        }
        const { cols, rows, u, tone } = wave;
        const middle = width / 2;
        const half = column / 2;
        ctx.lineWidth = 1;
        for (let j = 0; j < rows; j += 1) {
          const y = j * LATTICE_PITCH;
          for (let i = 0; i < cols; i += 1) {
            const at = j * cols + i;
            const lift = u[at] as number;
            if (lift < 0.02) continue;
            const x = i * LATTICE_PITCH;
            const off = column > 0 ? Math.min(1, Math.max(0, (Math.abs(x - middle) - half + 40) / 70)) : 1;
            const seen = 0.2 + 0.8 * off;
            // The eye answers to light by its logarithm: a front that has spread thin is still plainly a front.
            const lit = 1 - Math.exp(-lift * 4.2);
            const glow = lit * seen;
            const kind = tone[at] as number;
            const size = SPRITE * (0.7 + 0.55 * lit);
            ctx.globalAlpha = glow * strength;
            ctx.drawImage(sprites[kind] as HTMLCanvasElement, x - size / 2, y - size / 2, size, size);
            // Neighbours that are lifted together are joined for as long as they are.
            if (off < 0.05) continue;
            const right = i + 1 < cols ? Math.min(lift, u[at + 1] as number) : 0;
            const down = j + 1 < rows ? Math.min(lift, u[at + cols] as number) : 0;
            if (right > JOINED || down > JOINED) {
              ctx.strokeStyle = strokes[kind] as string;
              if (right > JOINED) {
                ctx.globalAlpha = Math.min(0.42, (right - JOINED) * 1.7) * off * strength;
                ctx.beginPath();
                ctx.moveTo(x + 3, y);
                ctx.lineTo(x + LATTICE_PITCH - 3, y);
                ctx.stroke();
              }
              if (down > JOINED) {
                ctx.globalAlpha = Math.min(0.42, (down - JOINED) * 1.7) * off * strength;
                ctx.beginPath();
                ctx.moveTo(x, y + 3);
                ctx.lineTo(x, y + LATTICE_PITCH - 3);
                ctx.stroke();
              }
            }
          }
        }
        ctx.globalAlpha = 1;
      },
    });

    const feel = (event: Excitation) => {
      const box = surface.getBoundingClientRect();
      // The page may be zoomed; the lattice is laid out in the surface's own pixels.
      const zoom = box.width / surface.offsetWidth || 1;
      const x = (event.x - box.left) / zoom;
      const y = (event.y - box.top) / zoom;
      if (surface.offsetWidth < LATTICE_PITCH * 4 || x < -60 || y < -60 || x > surface.offsetWidth + 60 || y > surface.offsetHeight + 60) return;
      wave ??= prepare();
      wave.excite(x + surface.scrollLeft, y + surface.scrollTop, event.energy, event.tone);
      task.setActive(true);
    };
    const touch = (event: PointerEvent) => {
      if (event.button !== 0 || !(event.target instanceof Element) || renderScheduler.getMetrics().yielding) return;
      const taken = event.target.closest(TAKEN);
      if (taken && taken !== surface && surface.contains(taken)) return;
      feel({ x: event.clientX, y: event.clientY, tone: "brand", energy: 0.34 });
    };
    const off = subscribeSubstrate(feel);
    surface.addEventListener("pointerdown", touch, { passive: true });
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (wave && (surface.clientWidth !== width || surface.clientHeight !== height)) {
        release();
        task.setActive(false);
      }
    });
    resized?.observe(surface);
    return () => {
      off();
      surface.removeEventListener("pointerdown", touch);
      resized?.disconnect();
      task.dispose();
      release();
    };
  }, [holds, dpr, column]);

  return <canvas ref={ref} width={0} height={0} aria-hidden="true" className="substrate-field" />;
}
