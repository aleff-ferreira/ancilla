import { useSyncExternalStore } from "react";
import { getEffectsPreference, subscribeEffectsPreference } from "./effects.js";

export type RenderTier = "webgpu" | "webgl2" | "canvas2d" | "static";

export interface RenderCapabilities {
  readonly tier: RenderTier;
  readonly dpr: number;
  readonly reducedMotion: boolean;
  readonly forcedColors: boolean;
  readonly hasWebGPU: boolean;
  readonly hasWebGL2: boolean;
}

export interface GPUAdapterLike {
  requestDevice(descriptor?: Record<string, unknown>): Promise<GPUDeviceLike>;
}

export interface GPUDeviceLike {
  createShaderModule(descriptor: { code: string }): unknown;
  createBuffer(descriptor: { size: number; usage: number; mappedAtCreation?: boolean }): GPUBufferLike;
  createBindGroupLayout(descriptor: Record<string, unknown>): unknown;
  createPipelineLayout(descriptor: Record<string, unknown>): unknown;
  createRenderPipeline(descriptor: Record<string, unknown>): unknown;
  createBindGroup(descriptor: Record<string, unknown>): unknown;
  createCommandEncoder(): GPUCommandEncoderLike;
  readonly queue: {
    writeBuffer(buffer: GPUBufferLike, bufferOffset: number, data: ArrayBufferView | ArrayBuffer): void;
    submit(commandBuffers: readonly unknown[]): void;
  };
  readonly lost?: Promise<{ reason?: string; message?: string }>;
  destroy?(): void;
}

export interface SharedWebGPUContext {
  readonly gpu: GPULike;
  readonly device: GPUDeviceLike;
  readonly format: string;
}

export interface GPUBufferLike {
  destroy(): void;
}

export interface GPUCommandEncoderLike {
  beginRenderPass(descriptor: Record<string, unknown>): GPURenderPassEncoderLike;
  finish(): unknown;
}

export interface GPURenderPassEncoderLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  setViewport?(x: number, y: number, width: number, height: number, minDepth: number, maxDepth: number): void;
  setScissorRect?(x: number, y: number, width: number, height: number): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  end(): void;
}

export interface GPUCanvasContextLike {
  configure(configuration: { device: GPUDeviceLike; format: string; alphaMode?: "opaque" | "premultiplied" }): void;
  unconfigure?(): void;
  getCurrentTexture(): { createView(): unknown };
}

export interface GPULike {
  requestAdapter(options?: { powerPreference?: "low-power" | "high-performance" }): Promise<GPUAdapterLike | null>;
  getPreferredCanvasFormat?(): string;
}

const SSR_CAPABILITIES: RenderCapabilities = Object.freeze({
  tier: "static",
  dpr: 1,
  reducedMotion: false,
  forcedColors: false,
  hasWebGPU: false,
  hasWebGL2: false,
});

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const FORCED_COLORS_QUERY = "(forced-colors: active)";

let webgl2Probed: boolean | null = null;
let webgl2Software = false;
let webgl2ReadBack = false;
let webgpuSupported: boolean | null = null;
let webgpuCompositingVerified: boolean | null = null;
let webgpuProbeStarted = false;
let sharedAdapterPromise: Promise<GPUAdapterLike | null> | null = null;
let sharedWebGPUContext: SharedWebGPUContext | null = null;
let sharedWebGPUPromise: Promise<SharedWebGPUContext | null> | null = null;
let listenersBound = false;
let cachedSnapshot: RenderCapabilities | null = null;
let pageZoom = 1;

const subscribers = new Set<() => void>();

function notifySubscribers(): void {
  cachedSnapshot = null;
  for (const fn of [...subscribers]) fn();
}

function readMediaMatch(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** WebGL drawn by the CPU (no usable GPU, a virtual machine, a blocked driver) takes the cores local inference runs on. */
const SOFTWARE_RENDERERS = /swiftshader|llvmpipe|softpipe|software|basic render/i;

function isSoftwareRenderer(gl: WebGL2RenderingContext): boolean {
  try {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? "") : String(gl.getParameter(gl.RENDERER) ?? "");
    return SOFTWARE_RENDERERS.test(name);
  } catch {
    return false;
  }
}

function probeWebGL2(): boolean {
  if (webgl2Probed !== null) return webgl2Probed;
  if (typeof document === "undefined") {
    webgl2Probed = false;
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      failIfMajorPerformanceCaveat: false,
    });
    if (!gl) {
      webgl2Probed = false;
      return false;
    }
    webgl2Software = isSoftwareRenderer(gl);
    const lose = gl.getExtension("WEBGL_lose_context");
    lose?.loseContext();
    webgl2Probed = true;
    return true;
  } catch {
    webgl2Probed = false;
    return false;
  }
}

function getNavigatorGPU(): GPULike | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & { gpu?: GPULike };
  return nav.gpu && typeof nav.gpu.requestAdapter === "function" ? nav.gpu : null;
}

function acquireSharedAdapter(): Promise<GPUAdapterLike | null> {
  if (sharedAdapterPromise) return sharedAdapterPromise;
  const gpu = getNavigatorGPU();
  if (!gpu) {
    webgpuSupported = false;
    return Promise.resolve(null);
  }
  sharedAdapterPromise = gpu
    .requestAdapter({ powerPreference: "low-power" })
    .then((adapter) => {
      const ok = Boolean(adapter);
      if (webgpuSupported !== ok) {
        webgpuSupported = ok;
        notifySubscribers();
      }
      if (!adapter) sharedAdapterPromise = null;
      return adapter ?? null;
    })
    .catch(() => {
      if (webgpuSupported !== false) {
        webgpuSupported = false;
        notifySubscribers();
      }
      sharedAdapterPromise = null;
      return null;
    });
  return sharedAdapterPromise;
}

function verifyWebGPUCompositing(ctx: SharedWebGPUContext): boolean {
  if (webgpuCompositingVerified !== null) return webgpuCompositingVerified;
  if (typeof document === "undefined") {
    webgpuCompositingVerified = true;
    return true;
  }
  let testCanvas: HTMLCanvasElement | null = null;
  let webgpuCtx: GPUCanvasContextLike | null = null;
  try {
    testCanvas = document.createElement("canvas");
    testCanvas.width = 2;
    testCanvas.height = 2;
    webgpuCtx = testCanvas.getContext("webgpu") as unknown as GPUCanvasContextLike | null;
    if (!webgpuCtx || typeof webgpuCtx.configure !== "function" || typeof webgpuCtx.getCurrentTexture !== "function") {
      webgpuCompositingVerified = false;
      return false;
    }
    if (typeof ctx.device.createCommandEncoder !== "function" || !ctx.device.queue) {
      webgpuCompositingVerified = true;
      return true;
    }
    webgpuCtx.configure({
      device: ctx.device,
      format: ctx.format,
      alphaMode: "premultiplied",
    });
    const encoder = ctx.device.createCommandEncoder();
    const view = webgpuCtx.getCurrentTexture().createView();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view,
          clearValue: { r: 0.2, g: 0.9, b: 0.6, a: 1 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    pass.end();
    ctx.device.queue.submit([encoder.finish()]);

    const readCanvas = document.createElement("canvas");
    readCanvas.width = 2;
    readCanvas.height = 2;
    const ctx2d = readCanvas.getContext("2d");
    if (!ctx2d) {
      webgpuCompositingVerified = false;
      return false;
    }
    ctx2d.drawImage(testCanvas, 0, 0);
    const alpha = ctx2d.getImageData(0, 0, 1, 1).data[3] ?? 0;
    webgpuCompositingVerified = alpha > 0;
    return webgpuCompositingVerified;
  } catch {
    webgpuCompositingVerified = false;
    return false;
  } finally {
    try {
      webgpuCtx?.unconfigure?.();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Acquires and caches a single shared WebGPU device + preferred canvas format per page.
 * Concurrent mounts coalesce onto the same in-flight promise, verify non-blank WebGPU swapchain
 * compositing, never throw unhandled rejections, and reset cleanly if `device.lost` resolves.
 */
export function getSharedWebGPUContextSync(): SharedWebGPUContext | null {
  return sharedWebGPUContext;
}

export function acquireSharedWebGPUContext(): Promise<SharedWebGPUContext | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (webgpuCompositingVerified === false) return Promise.resolve(null);
  if (sharedWebGPUContext) return Promise.resolve(sharedWebGPUContext);
  if (sharedWebGPUPromise) return sharedWebGPUPromise;
  const gpu = getNavigatorGPU();
  if (!gpu) return Promise.resolve(null);

  sharedWebGPUPromise = (async (): Promise<SharedWebGPUContext | null> => {
    try {
      const adapter = await acquireSharedAdapter();
      if (!adapter) return null;
      const device = await adapter.requestDevice();
      if (!device) {
        if (webgpuSupported !== false) {
          webgpuSupported = false;
          notifySubscribers();
        }
        return null;
      }
      const format = gpu.getPreferredCanvasFormat?.() ?? "bgra8unorm";
      const ctx: SharedWebGPUContext = { gpu, device, format };

      if (!verifyWebGPUCompositing(ctx)) {
        try {
          device.destroy?.();
        } catch {
          /* ignore */
        }
        if (webgpuSupported !== false) {
          webgpuSupported = false;
          notifySubscribers();
        }
        return null;
      }

      sharedWebGPUContext = ctx;
      if (webgpuSupported !== true) {
        webgpuSupported = true;
        notifySubscribers();
      }
      if (device.lost && typeof device.lost.then === "function") {
        void device.lost.then(
          () => {
            if (sharedWebGPUContext === ctx) {
              sharedWebGPUContext = null;
              sharedWebGPUPromise = null;
              sharedAdapterPromise = null;
              webgpuCompositingVerified = null;
              if (webgpuSupported !== false) {
                webgpuSupported = false;
                notifySubscribers();
              }
            }
          },
          () => {
            if (sharedWebGPUContext === ctx) {
              sharedWebGPUContext = null;
              sharedWebGPUPromise = null;
              sharedAdapterPromise = null;
              webgpuCompositingVerified = null;
              if (webgpuSupported !== false) {
                webgpuSupported = false;
                notifySubscribers();
              }
            }
          },
        );
      }
      return ctx;
    } catch {
      if (webgpuSupported !== false) {
        webgpuSupported = false;
        notifySubscribers();
      }
      return null;
    } finally {
      if (!sharedWebGPUContext) {
        sharedWebGPUPromise = null;
      }
    }
  })();

  return sharedWebGPUPromise;
}

function scheduleWebGPUProbe(): void {
  if (webgpuProbeStarted || typeof window === "undefined") return;
  if (webgpuCompositingVerified === false || webgpuSupported === false) {
    webgpuProbeStarted = true;
    webgpuSupported = false;
    return;
  }
  const gpu = getNavigatorGPU();
  if (!gpu) {
    webgpuSupported = false;
    return;
  }
  webgpuProbeStarted = true;
  webgpuSupported = true;
  void acquireSharedWebGPUContext().catch(() => null);
}

function hasCanvas2D(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    return typeof canvas.getContext === "function";
  } catch {
    return false;
  }
}

function bindEnvironmentListeners(): void {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;

  const listenQuery = (query: string) => {
    if (typeof window.matchMedia !== "function") return;
    try {
      const mq = window.matchMedia(query);
      const onChange = () => notifySubscribers();
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", onChange);
      } else if (typeof mq.addListener === "function") {
        mq.addListener(onChange);
      }
    } catch {
      /* ignore unsupported media query */
    }
  };

  listenQuery(REDUCED_MOTION_QUERY);
  listenQuery(FORCED_COLORS_QUERY);
  subscribeEffectsPreference(notifySubscribers);
  window.addEventListener("resize", notifySubscribers, { passive: true });
}

function computeCapabilities(): RenderCapabilities {
  if (typeof window === "undefined") return SSR_CAPABILITIES;
  bindEnvironmentListeners();

  const effects = getEffectsPreference();
  const screenDpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  const dpr = Math.min(2, Math.max(1, screenDpr * pageZoom));
  const reducedMotion = effects === "calm" || readMediaMatch(REDUCED_MOTION_QUERY);
  const forcedColors = readMediaMatch(FORCED_COLORS_QUERY);
  const hasWebGL2 = probeWebGL2() && (!(webgl2Software || webgl2ReadBack) || effects === "full");
  // WebGL2 draws everything here through one context. A WebGPU device would cost memory and start-up time next to it for
  // the same picture, so one is asked for only where WebGL2 is missing altogether.
  if (webgl2Probed === false) scheduleWebGPUProbe();
  const hasWebGPU = Boolean(webgpuSupported);

  let tier: RenderTier = "static";
  if (forcedColors) {
    tier = hasCanvas2D() ? "canvas2d" : "static";
  } else if (hasWebGPU) {
    tier = "webgpu";
  } else if (hasWebGL2) {
    tier = "webgl2";
  } else if (hasCanvas2D()) {
    tier = "canvas2d";
  }

  return Object.freeze({
    tier,
    dpr,
    reducedMotion,
    forcedColors,
    hasWebGPU,
    hasWebGL2,
  });
}

function subscribeCapabilities(listener: () => void): () => void {
  bindEnvironmentListeners();
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/**
 * Detects current rendering capabilities safely in browser, headless, and SSR environments.
 * GPU adapter probe updates reactively once resolved without blocking initial render.
 */
export function getRenderCapabilities(): RenderCapabilities {
  if (typeof window === "undefined") return SSR_CAPABILITIES;
  if (!cachedSnapshot) {
    cachedSnapshot = computeCapabilities();
  }
  return cachedSnapshot;
}

/** True when this machine's WebGL is emulated on the CPU, so the 2D versions are drawn unless the user asks for all of it. */
export function hasSoftwareWebGL(): boolean {
  return webgl2Software;
}

/**
 * For what no API tells: a GPU draws here, but the browser puts its pages together on the CPU, so every picture has to come
 * back before it can be shown. Whoever measures that says so once. From then on this machine counts as one without WebGL2,
 * and the 2D versions are drawn unless the user asks for all of it.
 */
export function reportWebGLReadBack(): void {
  if (webgl2ReadBack) return;
  webgl2ReadBack = true;
  notifySubscribers();
}

/**
 * How far the page zooms itself. Canvases are laid out in the page's pixels and shown in the screen's, so they need that many
 * more of their own, and no event tells of it. The desktop app zooms its window instead and leaves this at 1.
 */
export function setPageZoom(zoom: number): void {
  if (zoom === pageZoom) return;
  pageZoom = zoom;
  notifySubscribers();
}

/** Reactive subscription to hardware render tier, clamped DPR, reduced motion, and forced colors. */
export function useRenderCapabilities(): RenderCapabilities {
  return useSyncExternalStore(
    subscribeCapabilities,
    getRenderCapabilities,
    () => SSR_CAPABILITIES,
  );
}

/** Reactive hook tracking `(prefers-reduced-motion: reduce)` changes immediately. */
export function useReducedMotionPreference(): boolean {
  return useSyncExternalStore(
    subscribeCapabilities,
    () => getRenderCapabilities().reducedMotion,
    () => false,
  );
}
