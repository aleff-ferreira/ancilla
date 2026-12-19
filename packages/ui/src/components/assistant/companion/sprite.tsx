import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { renderScheduler, useReducedMotionPreference } from "../../../rendering/index.js";
import type { ImagePackData, PixelData } from "../../../types.js";
import type { AvatarMood } from "./faces.js";
import { framesOf } from "./pixel/pixel.js";
import { PixelSprite } from "./pixel/PixelSprite.js";

/**
 * A picture the user brought, drawn as an avatar: one picture, or a sprite sheet (a grid of frames, one row for each mood
 * that has its own). A mood that has no frames of its own wears the resting ones and moves in its own way, which the
 * stylesheet does to `.av-motion`; a mood that has them plays them, and the motion steps back to a quiet breath.
 */

/**
 * Which frame of an animation to show now: advances every `ms` via the shared `renderScheduler` while visible and motion
 * is allowed, pausing automatically off-screen, in hidden tabs, and when `prefers-reduced-motion: reduce` is active.
 */
export function useFrameClock(count: number, ms: number, paused = false, elementRef?: RefObject<Element | null>): number {
  const [frame, setFrame] = useState(0);
  const reducedMotion = useReducedMotionPreference();

  useEffect(() => {
    setFrame(0);
  }, [count, ms, reducedMotion]);

  useEffect(() => {
    if (count <= 1 || paused || reducedMotion || typeof window === "undefined") return undefined;
    const stepMs = Math.max(40, ms);
    let elapsed = 0;
    const task = renderScheduler.register({
      element: elementRef?.current ?? null,
      priority: -1,
      active: true,
      onFrame: (dt) => {
        elapsed += dt;
        if (elapsed >= stepMs) {
          const advance = Math.floor(elapsed / stepMs);
          elapsed = elapsed % stepMs;
          setFrame((f) => (f + advance) % count);
        }
      },
    });
    return () => {
      task.dispose();
    };
  }, [count, ms, paused, reducedMotion, elementRef]);

  return count <= 1 || reducedMotion ? 0 : frame % count;
}

/** The ground a picture or a pixel sprite stands on, so it is not floating in the dark. */
export function Ground() {
  return <ellipse cx="80" cy="147" rx="36" ry="5.4" className="fg-ground" />;
}

/** Wraps sprite content in the group the stylesheet moves: breath at rest, and a hop, a bounce or a shiver by mood. */
export function Motion(props: { own: boolean; children: ReactNode }) {
  return (
    <g className="av-motion" data-own={props.own ? "true" : "false"}>
      {props.children}
    </g>
  );
}

/** Pixel art, standing on the ground, moving by mood unless it has frames of its own for this one. */
export function PixelLook({ data, mood }: { data: PixelData; mood: AvatarMood }) {
  return (
    <>
      <Ground />
      <Motion own={framesOf(data, mood).own}>
        <PixelSprite data={data} mood={mood} />
      </Motion>
    </>
  );
}

/** The cell of a sheet (or the whole picture) that plays for this mood, as a nested viewport onto the picture. */
export function ImageSprite({ data, mood }: { data: ImagePackData; mood: AvatarMood }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const sheet = data.sheet;
  const row = sheet ? (sheet.moods[mood] ?? sheet.moods.idle) : undefined;
  const own = Boolean(sheet?.moods[mood]);
  const frames = sheet && row ? Math.max(1, Math.min(row.frames, sheet.cols)) : 1;
  const frame = useFrameClock(frames, row?.ms ?? 160, false, svgRef);
  const cols = sheet?.cols ?? 1;
  const rows = sheet?.rows ?? 1;
  const cw = data.w / cols;
  const ch = data.h / rows;
  const scale = Math.min(120 / cw, 120 / ch);
  const bw = cw * scale;
  const bh = ch * scale;
  return (
    <>
      <Ground />
      <Motion own={own}>
        <svg ref={svgRef} x={80 - bw / 2} y={144 - bh} width={bw} height={bh} viewBox={`${frame * cw} ${(row?.row ?? 0) * ch} ${cw} ${ch}`} aria-hidden="true">
          <image href={data.src} x="0" y="0" width={data.w} height={data.h} preserveAspectRatio="none" style={{ imageRendering: data.crisp ? "pixelated" : "auto" }} />
        </svg>
      </Motion>
    </>
  );
}
