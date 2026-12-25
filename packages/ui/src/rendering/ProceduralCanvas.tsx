import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from "react";
import {
  acquireSharedWebGPUContext,
  useRenderCapabilities,
  type GPUCanvasContextLike,
  type GPUDeviceLike,
  type RenderTier,
} from "./capabilities.js";
import { photonStage } from "./photon/stage.js";
import { renderScheduler, type QualityTier, type RenderTaskHandle } from "./scheduler.js";

export interface ProceduralCanvasFrame {
  readonly width: number;
  readonly height: number;
  readonly backingWidth: number;
  readonly backingHeight: number;
  readonly dpr: number;
  readonly dt: number;
  readonly now: number;
  readonly elapsedSec: number;
  readonly quality: QualityTier;
  readonly reducedMotion: boolean;
  readonly forcedColors: boolean;
  readonly tier: RenderTier;
  /**
   * This frame must be drawn, whatever the pace: the canvas is empty (it is new, has another size, or was given back by the
   * browser), or what is drawn now stays, for no other frame is on its way.
   */
  readonly fresh: boolean;
}

export interface WebGPUCanvasInitContext {
  readonly canvas: HTMLCanvasElement;
  readonly context: GPUCanvasContextLike;
  readonly device: GPUDeviceLike;
  readonly format: string;
}

export interface ProceduralCanvasControl {
  /** Something changed: draw again, and keep drawing until the surface says it has settled. */
  wake(): void;
}

export interface ProceduralCanvasProps {
  /** Wakes a surface that stopped drawing because its last frame returned `false`. */
  readonly controlRef?: Ref<ProceduralCanvasControl>;
  readonly width?: number;
  readonly height?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly active?: boolean;
  readonly priority?: number;
  readonly fpsCap?: number;
  readonly prefer2D?: boolean;
  /** Draws one frame. Returning `false` says nothing is moving any more: no further frame is asked for until `wake`. */
  readonly onDrawCanvas2D?: (ctx: CanvasRenderingContext2D, frame: ProceduralCanvasFrame) => void | boolean;
  readonly onInitWebGL?: (gl: WebGL2RenderingContext, canvas: HTMLCanvasElement) => (() => void) | void;
  readonly onDrawWebGL?: (gl: WebGL2RenderingContext, frame: ProceduralCanvasFrame) => void;
  readonly onInitWebGPU?: (ctx: WebGPUCanvasInitContext) => Promise<(() => void) | void> | (() => void) | void;
  readonly onDrawWebGPU?: (ctx: WebGPUCanvasInitContext, frame: ProceduralCanvasFrame) => void;
  readonly onFirstFrame?: (tier: RenderTier) => void;
  readonly onTierChange?: (tier: RenderTier) => void;
  readonly redrawKey?: unknown;
  readonly label?: string;
  readonly testId?: string;
  readonly "aria-hidden"?: boolean;
}

/** How often a surface that holds still looks whether the shaders it waits for are there. */
const STILL_RETRY_MS = 120;

function readThemeIsDark(): boolean {
  if (typeof document === "undefined") return true;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

export function isDarkThemeActive(): boolean {
  return readThemeIsDark();
}

export function ProceduralCanvas({
  controlRef,
  width,
  height,
  className,
  style,
  active = true,
  priority = 0,
  fpsCap,
  prefer2D = false,
  onDrawCanvas2D,
  onInitWebGL,
  onDrawWebGL,
  onInitWebGPU,
  onDrawWebGPU,
  onFirstFrame,
  onTierChange,
  redrawKey,
  label,
  testId,
  "aria-hidden": ariaHidden,
}: ProceduralCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const capabilities = useRenderCapabilities();

  const hasWebGPUHooks = Boolean(!prefer2D && onInitWebGPU && onDrawWebGPU);
  const hasWebGLHooks = Boolean(!prefer2D && onInitWebGL && onDrawWebGL);

  const [fallbackTier, setFallbackTier] = useState<RenderTier | null>(null);

  const desiredTier: RenderTier = (() => {
    if (capabilities.tier === "static") return "static";
    if (fallbackTier) {
      if (fallbackTier === "webgl2" && hasWebGLHooks && capabilities.hasWebGL2) return "webgl2";
      return "canvas2d";
    }
    if (capabilities.tier === "webgpu") {
      if (hasWebGPUHooks) return "webgpu";
      if (hasWebGLHooks && capabilities.hasWebGL2) return "webgl2";
      return "canvas2d";
    }
    if (capabilities.tier === "webgl2") {
      if (hasWebGLHooks) return "webgl2";
      return "canvas2d";
    }
    return "canvas2d";
  })();

  const sizeRef = useRef<{ cssW: number; cssH: number }>({
    cssW: width && width > 0 ? width : 160,
    cssH: height && height > 0 ? height : 160,
  });

  if (width && width > 0) sizeRef.current.cssW = width;
  if (height && height > 0) sizeRef.current.cssH = height;

  const draw2DRef = useRef(onDrawCanvas2D);
  draw2DRef.current = onDrawCanvas2D;
  const initGLRef = useRef(onInitWebGL);
  initGLRef.current = onInitWebGL;
  const drawGLRef = useRef(onDrawWebGL);
  drawGLRef.current = onDrawWebGL;
  const initGPURef = useRef(onInitWebGPU);
  initGPURef.current = onInitWebGPU;
  const drawGPURef = useRef(onDrawWebGPU);
  drawGPURef.current = onDrawWebGPU;
  const onFirstFrameRef = useRef(onFirstFrame);
  onFirstFrameRef.current = onFirstFrame;
  const onTierChangeRef = useRef(onTierChange);
  onTierChangeRef.current = onTierChange;

  const lastNotifiedTierRef = useRef<RenderTier | null>(null);
  const firstFrameTierRef = useRef<RenderTier | null>(null);

  useEffect(() => {
    if (lastNotifiedTierRef.current !== desiredTier) {
      lastNotifiedTierRef.current = desiredTier;
      onTierChangeRef.current?.(desiredTier);
    }
  }, [desiredTier]);

  const gpuRef = useRef<{
    tier: RenderTier;
    gl: WebGL2RenderingContext | null;
    ctx2d: CanvasRenderingContext2D | null;
    webgpu: WebGPUCanvasInitContext | null;
    cleanup: (() => void) | null;
  }>({ tier: "static", gl: null, ctx2d: null, webgpu: null, cleanup: null });

  const startMsRef = useRef<number>(typeof performance !== "undefined" ? performance.now() : 0);
  const drawStaticRef = useRef<(() => void) | null>(null);
  const taskRef = useRef<RenderTaskHandle | null>(null);
  const fpsCapRef = useRef<number | undefined>(fpsCap);
  fpsCapRef.current = fpsCap;

  useEffect(() => {
    taskRef.current?.setFpsCap(fpsCap);
  }, [fpsCap]);

  const dprRef = useRef(capabilities.dpr);
  dprRef.current = capabilities.dpr;

  const runs = active && !capabilities.reducedMotion;
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const wake = () => {
    if (runsRef.current && taskRef.current) taskRef.current.setActive(true);
    else drawStaticRef.current?.();
  };
  useImperativeHandle(controlRef, () => ({ wake }), []);

  // The theme's light is different light: what was drawn in the other one is drawn again.
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return undefined;
    const observer = new MutationObserver(wake);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  // Sync backing pixel dimensions cleanly without layout reads in RAF
  const syncCanvasBacking = (canvas: HTMLCanvasElement, dprScale: number): { cssW: number; cssH: number; bw: number; bh: number; effectiveDpr: number; fresh: boolean } => {
    const cssW = Math.max(1, sizeRef.current.cssW);
    const cssH = Math.max(1, sizeRef.current.cssH);
    const effectiveDpr = Math.min(dprRef.current, Math.max(1, dprScale));
    const bw = Math.max(1, Math.round(cssW * effectiveDpr));
    const bh = Math.max(1, Math.round(cssH * effectiveDpr));
    const fresh = canvas.width !== bw || canvas.height !== bh;
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
    return { cssW, cssH, bw, bh, effectiveDpr, fresh };
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || desiredTier === "static") return undefined;

    let cancelled = false;
    const state = gpuRef.current;

    const cleanupCurrent = () => {
      try {
        state.cleanup?.();
      } catch {
        /* ignore cleanup errors */
      }
      state.cleanup = null;
      state.gl = null;
      state.ctx2d = null;
      if (state.webgpu) {
        try {
          state.webgpu.context.unconfigure?.();
        } catch {
          /* ignore */
        }
        state.webgpu = null;
      }
      state.tier = "static";
    };

    const init2D = () => {
      cleanupCurrent();
      const ctx2d = canvas.getContext("2d", { alpha: true });
      if (!ctx2d) return;
      state.tier = "canvas2d";
      state.ctx2d = ctx2d;
    };

    const onContextLost = (event: Event) => {
      event.preventDefault();
      cleanupCurrent();
      setFallbackTier("canvas2d");
    };

    if (desiredTier === "webgpu") {
      void (async () => {
        try {
          const shared = await acquireSharedWebGPUContext();
          if (cancelled || !shared) {
            if (!cancelled) setFallbackTier("webgl2");
            return;
          }
          const context = canvas.getContext("webgpu") as unknown as GPUCanvasContextLike | null;
          if (!context) {
            if (!cancelled) setFallbackTier("webgl2");
            return;
          }
          syncCanvasBacking(canvas, dprRef.current);
          context.configure({
            device: shared.device,
            format: shared.format,
            alphaMode: "premultiplied",
          });
          const initCtx: WebGPUCanvasInitContext = {
            canvas,
            context,
            device: shared.device,
            format: shared.format,
          };
          const cleanup = await initGPURef.current?.(initCtx);
          if (cancelled) {
            if (typeof cleanup === "function") {
              try {
                cleanup();
              } catch {
                /* ignore cleanup error */
              }
            }
            try {
              context.unconfigure?.();
            } catch {
              /* ignore */
            }
            return;
          }
          cleanupCurrent();
          state.tier = "webgpu";
          state.webgpu = initCtx;
          state.cleanup = typeof cleanup === "function" ? cleanup : null;
          if (shared.device.lost && typeof shared.device.lost.then === "function") {
            void shared.device.lost.then(
              () => {
                if (cancelled) return;
                cleanupCurrent();
                setFallbackTier("webgl2");
                onTierChangeRef.current?.("webgl2");
              },
              () => {
                if (cancelled) return;
                cleanupCurrent();
                setFallbackTier("webgl2");
                onTierChangeRef.current?.("webgl2");
              },
            );
          }
          drawStaticRef.current?.();
        } catch {
          if (!cancelled) setFallbackTier("webgl2");
        }
      })();
      return () => {
        cancelled = true;
        cleanupCurrent();
      };
    }

    if (desiredTier === "webgl2") {
      canvas.addEventListener("webglcontextlost", onContextLost);
      const gl = canvas.getContext("webgl2", {
        alpha: true,
        antialias: true,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        powerPreference: "low-power",
      });
      if (!gl) {
        canvas.removeEventListener("webglcontextlost", onContextLost);
        setFallbackTier("canvas2d");
        return undefined;
      }
      syncCanvasBacking(canvas, dprRef.current);
      const cleanup = initGLRef.current?.(gl, canvas);
      cleanupCurrent();
      state.tier = "webgl2";
      state.gl = gl;
      state.cleanup = typeof cleanup === "function" ? cleanup : null;
      return () => {
        canvas.removeEventListener("webglcontextlost", onContextLost);
        cleanupCurrent();
      };
    }

    // A browser whose GPU process ends takes its canvases away, and gives them back empty half a second later. A surface may
    // have something that stands in until then. Without a width the canvas counts as new.
    const onContextRestored = () => {
      canvas.width = 0;
      wake();
    };

    init2D();
    canvas.addEventListener("contextlost", wake);
    canvas.addEventListener("contextrestored", onContextRestored);
    return () => {
      canvas.removeEventListener("contextlost", wake);
      canvas.removeEventListener("contextrestored", onContextRestored);
      cleanupCurrent();
    };
  }, [desiredTier]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || desiredTier === "static") return undefined;

    const renderFrame = (dt: number, now: number, dprScale: number, quality: QualityTier, stays = false): void | boolean => {
      const state = gpuRef.current;
      const { cssW, cssH, bw, bh, effectiveDpr, fresh } = syncCanvasBacking(canvas, dprScale);
      const frame: ProceduralCanvasFrame = {
        width: cssW,
        height: cssH,
        backingWidth: bw,
        backingHeight: bh,
        dpr: effectiveDpr,
        dt,
        now,
        elapsedSec: Math.max(0, (now - startMsRef.current) / 1000),
        quality,
        reducedMotion: capabilities.reducedMotion,
        forcedColors: capabilities.forcedColors,
        tier: state.tier,
        fresh: fresh || stays,
      };

      if (state.tier === "webgpu" && state.webgpu && drawGPURef.current) {
        try {
          drawGPURef.current(state.webgpu, frame);
          if (firstFrameTierRef.current !== "webgpu") {
            firstFrameTierRef.current = "webgpu";
            onFirstFrameRef.current?.("webgpu");
          }
        } catch {
          setFallbackTier("webgl2");
        }
        return;
      }
      if (state.tier === "webgl2" && state.gl && drawGLRef.current) {
        try {
          drawGLRef.current(state.gl, frame);
          if (firstFrameTierRef.current !== "webgl2") {
            firstFrameTierRef.current = "webgl2";
            onFirstFrameRef.current?.("webgl2");
          }
        } catch {
          setFallbackTier("canvas2d");
        }
        return;
      }
      if (state.ctx2d && draw2DRef.current) {
        state.ctx2d.setTransform(effectiveDpr, 0, 0, effectiveDpr, 0, 0);
        const going = draw2DRef.current(state.ctx2d, frame);
        if (firstFrameTierRef.current !== "canvas2d") {
          firstFrameTierRef.current = "canvas2d";
          onFirstFrameRef.current?.("canvas2d");
        }
        return going;
      }
    };

    let retry: ReturnType<typeof setTimeout> | null = null;
    const drawStatic = (): void | boolean => {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const going = renderFrame(16.6, now, capabilities.dpr, "high", true);
      // No frame comes after this one for a surface that holds still, so it waits for its shaders by itself.
      if (!runs && going !== false && photonStage.compiling && retry === null) {
        retry = setTimeout(() => {
          retry = null;
          drawStatic();
        }, STILL_RETRY_MS);
      }
      return going;
    };
    drawStaticRef.current = drawStatic;

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && (width === undefined || height === undefined)) {
      resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const box = entry.contentRect;
          if (box.width > 0 && box.height > 0) {
            sizeRef.current.cssW = width && width > 0 ? width : box.width;
            sizeRef.current.cssH = height && height > 0 ? height : box.height;
            drawStatic();
          }
        }
      });
      resizeObserver.observe(canvas);
    }

    const task = renderScheduler.register({
      element: canvas,
      priority,
      active: active && !capabilities.reducedMotion,
      fpsCap: fpsCapRef.current,
      onFrame: (dt, now, budget) => {
        if (renderFrame(dt, now, budget.dprScale, budget.quality) !== false) return;
        // What it comes to rest on may stay there for long: it is drawn once more with all that this screen can show.
        if (budget.quality === "high" || drawStatic() === false) task.setActive(false);
      },
    });
    taskRef.current = task;

    // Draw initial crisp frame immediately (covers active=false, reducedMotion, or first paint)
    drawStatic();

    return () => {
      if (retry !== null) clearTimeout(retry);
      taskRef.current = null;
      drawStaticRef.current = null;
      task.dispose();
      resizeObserver?.disconnect();
    };
  }, [desiredTier, width, height, active, priority, capabilities.dpr, capabilities.reducedMotion, capabilities.forcedColors, redrawKey]);

  const resolvedStyle: CSSProperties = {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...style,
  };

  return (
    <canvas
      key={desiredTier}
      ref={canvasRef}
      data-testid={testId}
      data-render-tier={desiredTier}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? ariaHidden : (ariaHidden ?? true)}
      className={className}
      style={resolvedStyle}
    />
  );
}
