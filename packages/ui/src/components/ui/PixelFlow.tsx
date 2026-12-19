import { type JSX, useEffect, useRef } from "react";
import {
  FULLSCREEN_QUAD_GLSL_VS,
  getRenderCapabilities,
  renderScheduler,
  useReducedMotionPreference,
} from "../../rendering/index.js";
import { cn } from "./primitives.js";

const CELL_PITCH = 4;
const PIXEL_DIMENSION = 2;
const MAX_DPR = 2;
const MAX_GPU_DIM = 512;
const ALPHA_BUCKETS = 8;

const PIXEL_FLOW_GLSL_FS = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform vec4 uGeom;  // width, height, timeSec, cellPitch
uniform vec4 uColor; // r, g, b, alpha

float hashCell(float col, float row, float cycle) {
  float value = sin(col * 127.1 + row * 311.7 + cycle * 74.7) * 43758.5453123;
  return fract(value);
}

void main() {
  float width = max(1.0, uGeom.x);
  float height = max(1.0, uGeom.y);
  float t = uGeom.z;
  float pitch = max(1.0, uGeom.w);

  float cols = floor(width / pitch);
  float rows = floor(height / pitch);
  if (cols <= 0.0 || rows <= 0.0) {
    fragColor = vec4(0.0);
    return;
  }

  float leftOffset = floor((width - cols * pitch) * 0.5);
  float topOffset = floor((height - rows * pitch) * 0.5);

  vec2 px = vec2(vUv.x * width, (1.0 - vUv.y) * height);
  float c = floor((px.x - leftOffset) / pitch);
  float r = floor((px.y - topOffset) / pitch);
  if (c < 0.0 || c >= cols || r < 0.0 || r >= rows) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 cellLocal = vec2(px.x - (leftOffset + c * pitch), px.y - (topOffset + r * pitch));
  if (cellLocal.x < 1.0 || cellLocal.x >= 1.0 + ${PIXEL_DIMENSION.toFixed(1)} ||
      cellLocal.y < 1.0 || cellLocal.y >= 1.0 + ${PIXEL_DIMENSION.toFixed(1)}) {
    fragColor = vec4(0.0);
    return;
  }

  float u = cols > 1.0 ? c / (cols - 1.0) : 1.0;
  float v = rows > 1.0 ? r / (rows - 1.0) : 0.5;
  float densityRamp = 0.14 + 0.86 * pow(u, 1.4);
  float edgeFade = u * u * (3.0 - 2.0 * u);
  float primaryWave = 0.5 + 0.5 * sin(u * 7.2 - t * 1.15);
  float vEdge = sin(v * 3.14159265);
  float seed = hashCell(c, r, 0.0);
  float speed = 0.42 + seed * 0.58;
  float cycleTime = t * speed + seed * 11.7;
  float cycleIndex = floor(cycleTime);
  float phase = cycleTime - cycleIndex;

  float pulse = phase < 0.14 ? (phase / 0.14) : exp(-(phase - 0.14) * 3.6);
  float harmonic = 0.5 + 0.5 * cos(u * 4.5 + v * 3.2 - t * 0.72 + seed * 2.1);
  float threshold = min(1.0, 0.08 + densityRamp * (0.42 + 0.42 * primaryWave + 0.16 * harmonic));
  float gate = hashCell(c, r, cycleIndex) < threshold ? 1.0 : 0.24;

  float baseLuminance = 0.05 + 0.1 * densityRamp;
  float activeLuminance = (0.28 + 0.62 * densityRamp) * pulse * gate;
  float alpha = clamp(edgeFade * (0.35 + 0.65 * vEdge) * (baseLuminance + activeLuminance) * uColor.a, 0.0, 1.0);
  if (alpha <= 0.01) {
    fragColor = vec4(0.0);
    return;
  }

  fragColor = vec4(uColor.rgb * alpha, alpha);
}
`;

interface OffscreenPixelFlowGPU {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  readonly program: WebGLProgram;
  readonly vao: WebGLVertexArrayObject | null;
  readonly uGeom: WebGLUniformLocation | null;
  readonly uColor: WebGLUniformLocation | null;
  lost: boolean;
}

let sharedPixelFlowGPU: OffscreenPixelFlowGPU | null = null;
let sharedPixelFlowGPUDisabled = false;

function getSharedPixelFlowGPU(): OffscreenPixelFlowGPU | null {
  if (sharedPixelFlowGPUDisabled || typeof document === "undefined") return null;
  if (sharedPixelFlowGPU && !sharedPixelFlowGPU.lost && !sharedPixelFlowGPU.gl.isContextLost()) {
    return sharedPixelFlowGPU;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 128;
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      powerPreference: "low-power",
    });
    if (!gl) {
      sharedPixelFlowGPUDisabled = true;
      return null;
    }
    const compile = (type: number, src: string): WebGLShader | null => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
      }
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, FULLSCREEN_QUAD_GLSL_VS);
    const fs = compile(gl.FRAGMENT_SHADER, PIXEL_FLOW_GLSL_FS);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      sharedPixelFlowGPUDisabled = true;
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      sharedPixelFlowGPUDisabled = true;
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      sharedPixelFlowGPUDisabled = true;
      return null;
    }

    const vao = typeof gl.createVertexArray === "function" ? gl.createVertexArray() : null;
    if (vao) gl.bindVertexArray(vao);
    const gpu: OffscreenPixelFlowGPU = {
      canvas,
      gl,
      program,
      vao,
      uGeom: gl.getUniformLocation(program, "uGeom"),
      uColor: gl.getUniformLocation(program, "uColor"),
      lost: false,
    };
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      gpu.lost = true;
      sharedPixelFlowGPU = null;
    });
    sharedPixelFlowGPU = gpu;
    return gpu;
  } catch {
    sharedPixelFlowGPUDisabled = true;
    return null;
  }
}

let colorProbeCtx: CanvasRenderingContext2D | null = null;

function parseCssColorRgba(cssColor: string): [number, number, number, number] {
  const rgbMatch = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (rgbMatch) {
    return [
      Number(rgbMatch[1]) / 255,
      Number(rgbMatch[2]) / 255,
      Number(rgbMatch[3]) / 255,
      rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1,
    ];
  }
  if (typeof document !== "undefined") {
    try {
      if (!colorProbeCtx) {
        const swatch = document.createElement("canvas");
        swatch.width = 1;
        swatch.height = 1;
        colorProbeCtx = swatch.getContext("2d", { willReadFrequently: true });
      }
      if (colorProbeCtx) {
        colorProbeCtx.clearRect(0, 0, 1, 1);
        colorProbeCtx.fillStyle = cssColor || "#ffffff";
        colorProbeCtx.fillRect(0, 0, 1, 1);
        const d = colorProbeCtx.getImageData(0, 0, 1, 1).data;
        return [(d[0] ?? 255) / 255, (d[1] ?? 255) / 255, (d[2] ?? 255) / 255, (d[3] ?? 255) / 255];
      }
    } catch {
      /* ignore swatch probe failure */
    }
  }
  return [1, 1, 1, 1];
}

/**
 * Deterministic hash generator for lattice coordinates in [0, 1).
 */
function hashCell(col: number, row: number, cycle = 0): number {
  const value = Math.sin(col * 127.1 + row * 311.7 + cycle * 74.7) * 43758.5453123;
  return value - Math.floor(value);
}

function drawBatchedCanvas2D(
  context: CanvasRenderingContext2D,
  viewWidth: number,
  viewHeight: number,
  elapsedSeconds: number,
  textColor: string,
): void {
  context.clearRect(0, 0, viewWidth, viewHeight);
  context.fillStyle = textColor;

  const columnCount = Math.floor(viewWidth / CELL_PITCH);
  const rowCount = Math.floor(viewHeight / CELL_PITCH);
  if (columnCount <= 0 || rowCount <= 0) return;

  const leftOffset = Math.floor((viewWidth - columnCount * CELL_PITCH) / 2);
  const topOffset = Math.floor((viewHeight - rowCount * CELL_PITCH) / 2);

  const buckets: number[][] = Array.from({ length: ALPHA_BUCKETS }, () => []);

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
      const clamped = Math.min(1, alpha);
      const bucketIdx = Math.min(ALPHA_BUCKETS - 1, Math.floor(clamped * ALPHA_BUCKETS));
      buckets[bucketIdx]!.push(xPos, topOffset + r * CELL_PITCH + 1);
    }
  }

  for (let b = 0; b < ALPHA_BUCKETS; b++) {
    const coords = buckets[b]!;
    if (coords.length === 0) continue;
    context.globalAlpha = (b + 0.5) / ALPHA_BUCKETS;
    context.beginPath();
    for (let i = 0; i < coords.length; i += 2) {
      context.rect(coords[i]!, coords[i + 1]!, PIXEL_DIMENSION, PIXEL_DIMENSION);
    }
    context.fill();
  }
  context.globalAlpha = 1;
}

export interface PixelFlowProps {
  className?: string;
}

/**
 * Procedural photonic lattice background with smooth bioluminescent decay.
 * Routes through the centralized `renderScheduler` with shared offscreen WebGL2
 * shader blitting and batched Canvas2D fallback, pausing cleanly when offscreen,
 * hidden, or when `prefers-reduced-motion: reduce` is active.
 */
export function PixelFlow({ className }: PixelFlowProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reducedMotionPref = useReducedMotionPreference();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const context = canvas.getContext("2d");
    if (!context) return undefined;

    let reducedMotion = reducedMotionPref || getRenderCapabilities().reducedMotion;
    let viewWidth = 0;
    let viewHeight = 0;
    let currentDpr = 1;
    let textColor = "";
    let rgbaColor: [number, number, number, number] = [1, 1, 1, 1];
    let elapsedSec = 0;

    const refreshColor = () => {
      textColor = getComputedStyle(canvas).color;
      rgbaColor = parseCssColorRgba(textColor);
    };

    const updateDimensions = (): void => {
      currentDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const boundingBox = canvas.getBoundingClientRect();
      viewWidth = boundingBox.width;
      viewHeight = boundingBox.height;

      const backingW = Math.max(1, Math.round(viewWidth * currentDpr));
      const backingH = Math.max(1, Math.round(viewHeight * currentDpr));
      if (canvas.width !== backingW) canvas.width = backingW;
      if (canvas.height !== backingH) canvas.height = backingH;
      context.setTransform(currentDpr, 0, 0, currentDpr, 0, 0);
      refreshColor();
    };

    const drawFrame = (timeSec: number): void => {
      if (viewWidth <= 0 || viewHeight <= 0) return;

      const caps = getRenderCapabilities();
      if (caps.hasWebGL2 && !caps.forcedColors) {
        const gpu = getSharedPixelFlowGPU();
        if (gpu && !gpu.lost && !gpu.gl.isContextLost()) {
          try {
            const rw = Math.max(1, Math.min(MAX_GPU_DIM, Math.round(viewWidth * currentDpr)));
            const rh = Math.max(1, Math.min(MAX_GPU_DIM, Math.round(viewHeight * currentDpr)));
            if (gpu.canvas.width !== rw) gpu.canvas.width = rw;
            if (gpu.canvas.height !== rh) gpu.canvas.height = rh;
            const gl = gpu.gl;
            if (gpu.vao) gl.bindVertexArray(gpu.vao);
            gl.viewport(0, 0, rw, rh);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.useProgram(gpu.program);
            if (gpu.uGeom) gl.uniform4f(gpu.uGeom, viewWidth, viewHeight, timeSec, CELL_PITCH);
            if (gpu.uColor) gl.uniform4f(gpu.uColor, rgbaColor[0], rgbaColor[1], rgbaColor[2], rgbaColor[3]);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            context.clearRect(0, 0, viewWidth, viewHeight);
            context.drawImage(gpu.canvas, 0, 0, rw, rh, 0, 0, viewWidth, viewHeight);
            renderScheduler.recordGpuMetrics(1);
            return;
          } catch {
            gpu.lost = true;
            sharedPixelFlowGPU = null;
          }
        }
      }

      drawBatchedCanvas2D(context, viewWidth, viewHeight, timeSec, textColor);
    };

    updateDimensions();

    const task = renderScheduler.register({
      element: canvas,
      priority: -1,
      active: !reducedMotion && viewWidth > 0 && viewHeight > 0,
      fpsCap: 30,
      onFrame: (dt) => {
        elapsedSec += dt / 1000;
        drawFrame(elapsedSec);
      },
    });

    if (reducedMotion || (viewWidth > 0 && viewHeight > 0)) {
      drawFrame(0);
    }

    const motionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;

    const handleMotionChange = (evt: MediaQueryListEvent): void => {
      reducedMotion = evt.matches;
      task.setActive(!reducedMotion && viewWidth > 0 && viewHeight > 0);
      if (reducedMotion) {
        drawFrame(0);
      }
    };
    motionQuery?.addEventListener?.("change", handleMotionChange);

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            updateDimensions();
            task.setActive(!reducedMotion && viewWidth > 0 && viewHeight > 0);
            if (reducedMotion) {
              drawFrame(0);
            }
          })
        : null;
    resizeObserver?.observe(canvas);

    const themeObserver = new MutationObserver(() => {
      refreshColor();
      if (reducedMotion) {
        drawFrame(0);
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    return () => {
      task.dispose();
      motionQuery?.removeEventListener?.("change", handleMotionChange);
      resizeObserver?.disconnect();
      themeObserver.disconnect();
    };
  }, [reducedMotionPref]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={cn("pointer-events-none block size-full", className)}
    />
  );
}
