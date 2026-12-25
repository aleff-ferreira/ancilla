import { getRenderCapabilities, reportWebGLReadBack } from "../capabilities.js";
import { renderScheduler } from "../scheduler.js";
import { FULLSCREEN_VS, GLSL_COMMON, GLSL_HEAD } from "./glsl.js";

/**
 * The photon stage: one WebGL2 context for the whole application. A surface draws into it and the result is copied to
 * that surface's own 2D canvas in the same task, so any number of surfaces share one context, one set of programs and
 * one set of HDR targets. Targets are sized to the largest surface in use, freed a few seconds after the last draw, and
 * counted against the scheduler's budget: at rest the stage holds nothing worth measuring.
 */

export interface ProgramSource {
  readonly key: string;
  readonly fs: string;
  readonly vs?: string;
}

export class PhotonProgram {
  private readonly locations = new Map<string, WebGLUniformLocation | null>();

  constructor(
    private readonly gl: WebGL2RenderingContext,
    readonly handle: WebGLProgram,
  ) {}

  private at(name: string): WebGLUniformLocation | null {
    let loc = this.locations.get(name);
    if (loc === undefined) {
      loc = this.gl.getUniformLocation(this.handle, name);
      this.locations.set(name, loc);
    }
    return loc;
  }

  f1(name: string, x: number): this {
    this.gl.uniform1f(this.at(name), x);
    return this;
  }
  f2(name: string, x: number, y: number): this {
    this.gl.uniform2f(this.at(name), x, y);
    return this;
  }
  f3(name: string, v: readonly [number, number, number]): this {
    this.gl.uniform3f(this.at(name), v[0], v[1], v[2]);
    return this;
  }
  f4(name: string, x: number, y: number, z: number, w: number): this {
    this.gl.uniform4f(this.at(name), x, y, z, w);
    return this;
  }
  fv4(name: string, values: Float32Array): this {
    this.gl.uniform4fv(this.at(name), values);
    return this;
  }
  fv1(name: string, values: Float32Array): this {
    this.gl.uniform1fv(this.at(name), values);
    return this;
  }
  i1(name: string, x: number): this {
    this.gl.uniform1i(this.at(name), x);
    return this;
  }
}

interface Target {
  readonly fbo: WebGLFramebuffer;
  readonly tex: WebGLTexture;
  readonly w: number;
  readonly h: number;
}

type TargetName = "hdr" | "b1" | "b2" | "b3";

interface ProgramEntry {
  readonly handle: WebGLProgram;
  readonly vs: WebGLShader;
  readonly fs: WebGLShader;
  program: PhotonProgram | null;
  failed: boolean;
  /** When a surface last asked for it in vain. */
  asked: number;
}

interface ParallelCompile {
  readonly COMPLETION_STATUS_KHR: number;
}

/** Longest side of a surface, in device pixels, and the most pixels one surface may shade. */
export const PHOTON_MAX_DIM = 3072;
export const PHOTON_MAX_PIXELS = 3_600_000;

const GRID = 64;
const RELEASE_TARGETS_MS = 4_000;
const RELEASE_CANVAS_MS = 30_000;
/** Whoever waits for a program asks for it many times a second: after this long its surface is gone, or draws in 2D by now. */
const WAITED_FOR_MS = 1_000;

const DOWN_FS = `${GLSL_HEAD}
in vec2 vUv;
out vec4 o;
uniform sampler2D uSrc;
uniform vec4 uMap; // uv scale, texel
void main() {
  vec2 uv = vUv * uMap.xy;
  vec2 t = uMap.zw;
  vec2 hi = uMap.xy - t * 0.5;
  vec4 s = texture(uSrc, min(uv, hi)) * 4.0;
  s += texture(uSrc, clamp(uv + vec2(-t.x, -t.y), t * 0.5, hi));
  s += texture(uSrc, clamp(uv + vec2(t.x, -t.y), t * 0.5, hi));
  s += texture(uSrc, clamp(uv + vec2(-t.x, t.y), t * 0.5, hi));
  s += texture(uSrc, clamp(uv + vec2(t.x, t.y), t * 0.5, hi));
  o = s * 0.125;
}
`;

const UP_FS = `${GLSL_HEAD}
in vec2 vUv;
out vec4 o;
uniform sampler2D uSrc;
uniform vec4 uMap;
uniform float uGain;
vec4 at(vec2 uv) { return texture(uSrc, clamp(uv, uMap.zw * 0.5, uMap.xy - uMap.zw * 0.5)); }
void main() {
  vec2 uv = vUv * uMap.xy;
  vec2 t = uMap.zw;
  vec4 s = at(uv + vec2(-t.x * 2.0, 0.0)) + at(uv + vec2(t.x * 2.0, 0.0)) + at(uv + vec2(0.0, -t.y * 2.0)) + at(uv + vec2(0.0, t.y * 2.0));
  s += 2.0 * (at(uv + vec2(-t.x, t.y)) + at(uv + t) + at(uv + vec2(t.x, -t.y)) + at(uv - t));
  o = s * (uGain / 12.0);
}
`;

const RESOLVE_FS = `${GLSL_HEAD}${GLSL_COMMON}
in vec2 vUv;
out vec4 o;
uniform sampler2D uHdr;
uniform sampler2D uBloom;
uniform vec4 uMap;     // hdr uv scale, bloom uv scale
uniform vec4 uTone;    // dark, exposure, bloom gain, device pixels per css pixel
uniform vec4 uLattice; // pitch css px (0 off), radius css px, resting light, light taken from the glow
uniform vec3 uLatticeColor;
uniform vec2 uSize;    // css px
uniform vec4 uCards[24]; // left, top, right, bottom: the substrate is not drawn on top of these
uniform int uCardCount;
void main() {
  vec4 h = texture(uHdr, vUv * uMap.xy);
  vec4 b = texture(uBloom, vUv * uMap.zw);
  vec3 e = h.rgb + b.rgb * uTone.z;
  float w = h.a + b.a * uTone.z;
  if (uLattice.x > 0.0) {
    // The substrate's own dots, lit by whatever light is near them: they are matter in the same scene.
    vec2 p = vec2(vUv.x, 1.0 - vUv.y) * uSize;
    vec2 q = p - uLattice.x * (floor(p / uLattice.x) + 0.5);
    float px = 0.75 / uTone.w;
    float dotCov = 1.0 - smoothstep(uLattice.y - px, uLattice.y + px, length(q));
    if (dotCov > 0.0) {
      for (int i = 0; i < uCardCount; i++) {
        vec4 c = uCards[i];
        if (p.x > c.x && p.x < c.z && p.y > c.y && p.y < c.w) dotCov = 0.0;
      }
    }
    float light = uLattice.z + min(b.a * uLattice.w, 1.4);
    vec3 tint = b.a > 1e-4 ? mix(uLatticeColor, b.rgb / b.a, min(b.a * uLattice.w, 0.8)) : uLatticeColor;
    e += tint * dotCov * light;
    w += dotCov * light;
  }
  o = resolveLight(e * uTone.y, w * uTone.y, uTone.x, gl_FragCoord.xy);
}
`;

export interface ResolveOptions {
  readonly dark: boolean;
  readonly exposure?: number;
  readonly bloom?: number;
  readonly dpr: number;
  readonly cssW: number;
  readonly cssH: number;
  /** Boxes the substrate lattice is not drawn on: left, top, right, bottom in css px, at most 24. */
  readonly cards?: Float32Array | null;
  readonly lattice?: { readonly pitch: number; readonly radius: number; readonly rest: number; readonly lit: number; readonly color: readonly [number, number, number] } | null;
}

/** How many copies are judged together, and what the middle one of them may take. */
export const COPIES_JUDGED = 24;
export const READ_BACK_MS = 3;

/**
 * Copying a picture to a 2D canvas is a note to the GPU and takes no time (0.1 ms at most, on a card that is busy with other
 * work too), except where the browser composites on the CPU. There the copy waits for the pixels to come back: 7 to 10 ms for
 * each surface, however small, on the thread everything else runs on. The middle of a run of copies tells the two apart, so
 * a few late frames prove nothing.
 */
export class CopyJudge {
  private readonly run: number[] = [];

  /** Takes one copy's time; true when the run it completes came back through the CPU. */
  slow(ms: number): boolean {
    this.run.push(ms);
    if (this.run.length < COPIES_JUDGED) return false;
    const middle = this.run.sort((a, b) => a - b)[COPIES_JUDGED >> 1] as number;
    this.run.length = 0;
    return middle >= READ_BACK_MS;
  }
}

export class PhotonStage {
  private readonly copies = new CopyJudge();
  private canvas: HTMLCanvasElement | null = null;
  private context: WebGL2RenderingContext | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private parallel: ParallelCompile | null = null;
  private hdrCapable = false;
  private disabled = false;
  private readonly programs = new Map<string, ProgramEntry>();
  private readonly targets = new Map<TargetName, Target>();
  private extraBytes = 0;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPaint = 0;
  /** Changes whenever the context is new: whatever a module uploaded under another epoch is gone. */
  epoch = 0;

  get gl(): WebGL2RenderingContext {
    return this.context as WebGL2RenderingContext;
  }

  /** True when a surface may try the GPU now. Programs may still be compiling. */
  available(): boolean {
    if (this.disabled || typeof document === "undefined") return false;
    const caps = getRenderCapabilities();
    if (!caps.hasWebGL2 || caps.forcedColors) return false;
    return this.ensureContext();
  }

  get supportsHdr(): boolean {
    return this.hdrCapable;
  }

  private ensureContext(): boolean {
    if (this.context && !this.context.isContextLost()) return true;
    if (this.disabled) return false;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const gl = canvas.getContext("webgl2", {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        powerPreference: "low-power",
      });
      if (!gl) {
        this.disabled = true;
        return false;
      }
      this.forget();
      this.canvas = canvas;
      this.context = gl;
      this.epoch += 1;
      this.hdrCapable = Boolean(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
      this.parallel = gl.getExtension("KHR_parallel_shader_compile") as ParallelCompile | null;
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      canvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        if (this.context === gl) this.forget();
      });
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  }

  /** Drops every reference to a context that is gone; the next paint builds a new one. */
  private forget(): void {
    this.programs.clear();
    this.targets.clear();
    this.extraBytes = 0;
    this.context = null;
    this.canvas = null;
    this.vao = null;
  }

  /** The default vertex array: no attributes, for programs that draw the oversized triangle. */
  bindEmptyVao(): void {
    this.gl.bindVertexArray(this.vao);
  }

  /** A linked program, or null while the driver is still compiling it (the caller draws its 2D version meanwhile). */
  program(source: ProgramSource): PhotonProgram | null {
    const gl = this.context;
    if (!gl) return null;
    let entry = this.programs.get(source.key);
    if (!entry) {
      const vs = gl.createShader(gl.VERTEX_SHADER);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      const handle = gl.createProgram();
      if (!vs || !fs || !handle) return null;
      gl.shaderSource(vs, source.vs ?? FULLSCREEN_VS);
      gl.compileShader(vs);
      gl.shaderSource(fs, source.fs);
      gl.compileShader(fs);
      gl.attachShader(handle, vs);
      gl.attachShader(handle, fs);
      gl.linkProgram(handle);
      entry = { handle, vs, fs, program: null, failed: false, asked: performance.now() };
      this.programs.set(source.key, entry);
      if (this.parallel) return null;
    }
    if (entry.failed) return null;
    if (entry.program) return entry.program;
    if (this.parallel && !gl.getProgramParameter(entry.handle, this.parallel.COMPLETION_STATUS_KHR)) {
      entry.asked = performance.now();
      return null;
    }
    if (!gl.getProgramParameter(entry.handle, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) {
        entry.failed = true;
        const log = [gl.getShaderInfoLog(entry.vs), gl.getShaderInfoLog(entry.fs), gl.getProgramInfoLog(entry.handle)].filter(Boolean).join("\n");
        console.warn(`Ancilla: the ${source.key} shader did not link; its 2D version is used. ${log}`);
      }
      return null;
    }
    gl.deleteShader(entry.vs);
    gl.deleteShader(entry.fs);
    entry.program = new PhotonProgram(gl, entry.handle);
    return entry.program;
  }

  /** True while a program that is waited for is still being compiled, so asking again soon is worth it. */
  get compiling(): boolean {
    const now = performance.now();
    for (const entry of this.programs.values()) if (!entry.program && !entry.failed && now - entry.asked < WAITED_FOR_MS) return true;
    return false;
  }

  /** Bytes a module holds outside the stage's own targets (companion textures). */
  account(deltaBytes: number): void {
    this.extraBytes = Math.max(0, this.extraBytes + deltaBytes);
  }

  get bytes(): number {
    let total = this.extraBytes;
    if (this.canvas) total += this.canvas.width * this.canvas.height * 4;
    for (const t of this.targets.values()) total += t.w * t.h * 8;
    return total;
  }

  /**
   * Draws one surface and copies it to `target`, pixel for pixel. `draw` returns false when it could not draw (a program
   * is still compiling), and then nothing is copied and the caller falls back.
   */
  paint(target: CanvasRenderingContext2D, bw: number, bh: number, draw: (stage: PhotonStage) => boolean): boolean {
    if (bw < 1 || bh < 1 || bw > PHOTON_MAX_DIM || bh > PHOTON_MAX_DIM || bw * bh > PHOTON_MAX_PIXELS) return false;
    // A canvas that the browser has taken away keeps nothing of what is copied to it.
    if (target.isContextLost?.() || !this.available()) return false;
    const gl = this.gl;
    const canvas = this.canvas as HTMLCanvasElement;
    const needW = Math.ceil(bw / GRID) * GRID;
    const needH = Math.ceil(bh / GRID) * GRID;
    if (canvas.width < needW) canvas.width = needW;
    if (canvas.height < needH) canvas.height = needH;
    this.lastPaint = typeof performance !== "undefined" ? performance.now() : Date.now();
    this.toScreen(bw, bh);
    let drawn = false;
    try {
      drawn = draw(this);
    } catch {
      drawn = false;
    }
    if (!drawn || gl.isContextLost()) return false;
    target.save();
    if (typeof target.setTransform === "function") target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, bw, bh);
    const asked = performance.now();
    target.drawImage(canvas, 0, canvas.height - bh, bw, bh, 0, 0, bw, bh);
    if (this.copies.slow(performance.now() - asked)) reportWebGLReadBack();
    target.restore();
    renderScheduler.recordGpuMetrics(1, this.bytes);
    this.armRelease();
    return true;
  }

  /** Binds the part of the visible buffer this surface uses, cleared. */
  toScreen(bw: number, bh: number, clear = true): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, bw, bh);
    if (clear) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, bw, bh);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.SCISSOR_TEST);
    }
    gl.disable(gl.BLEND);
  }

  private target(name: TargetName, w: number, h: number): Target | null {
    const gl = this.gl;
    const current = this.targets.get(name);
    if (current && current.w >= w && current.h >= h) return current;
    const tw = Math.max(current?.w ?? 0, Math.ceil(w / GRID) * GRID);
    const th = Math.max(current?.h ?? 0, Math.ceil(h / GRID) * GRID);
    if (current) {
      gl.deleteFramebuffer(current.fbo);
      gl.deleteTexture(current.tex);
      this.targets.delete(name);
    }
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return null;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, tw, th);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      this.hdrCapable = false;
      return null;
    }
    const made: Target = { fbo, tex, w: tw, h: th };
    this.targets.set(name, made);
    return made;
  }

  private bindTarget(t: Target, w: number, h: number): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.viewport(0, 0, w, h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);
  }

  /** Binds the cleared HDR buffer: linear light in rgb, deposited weight in alpha. */
  beginHdr(bw: number, bh: number): boolean {
    if (!this.hdrCapable) return false;
    const t = this.target("hdr", bw, bh);
    if (!t) return false;
    this.bindTarget(t, bw, bh);
    return true;
  }

  /** Spreads the HDR buffer's light (three octaves) and resolves both to the visible buffer. */
  resolveHdr(bw: number, bh: number, options: ResolveOptions): boolean {
    const down = this.program({ key: "bloom-down", fs: DOWN_FS });
    const up = this.program({ key: "bloom-up", fs: UP_FS });
    const resolve = this.program({ key: "resolve", fs: RESOLVE_FS });
    if (!down || !up || !resolve) return false;
    const gl = this.gl;
    const hdr = this.targets.get("hdr");
    if (!hdr) return false;
    const sizes = [1, 2, 3].map((n) => ({ w: Math.max(2, Math.ceil(bw / 2 ** n)), h: Math.max(2, Math.ceil(bh / 2 ** n)) }));
    const levels: Target[] = [];
    for (let i = 0; i < 3; i += 1) {
      const size = sizes[i] as { w: number; h: number };
      const t = this.target(`b${i + 1}` as TargetName, size.w, size.h);
      if (!t) return false;
      levels.push(t);
    }
    this.bindEmptyVao();
    gl.disable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);
    gl.useProgram(down.handle);
    down.i1("uSrc", 0);
    let source: Target = hdr;
    let sw = bw;
    let sh = bh;
    for (let i = 0; i < 3; i += 1) {
      const t = levels[i] as Target;
      const size = sizes[i] as { w: number; h: number };
      this.bindTarget(t, size.w, size.h);
      gl.bindTexture(gl.TEXTURE_2D, source.tex);
      down.f4("uMap", sw / source.w, sh / source.h, 1 / source.w, 1 / source.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      source = t;
      sw = size.w;
      sh = size.h;
    }
    gl.useProgram(up.handle);
    up.i1("uSrc", 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = 1; i >= 0; i -= 1) {
      const from = levels[i + 1] as Target;
      const fromSize = sizes[i + 1] as { w: number; h: number };
      const to = levels[i] as Target;
      const toSize = sizes[i] as { w: number; h: number };
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
      gl.viewport(0, 0, toSize.w, toSize.h);
      gl.bindTexture(gl.TEXTURE_2D, from.tex);
      up.f4("uMap", fromSize.w / from.w, fromSize.h / from.h, 0.5 / from.w, 0.5 / from.h).f1("uGain", 0.85);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);
    this.toScreen(bw, bh);
    const wide = levels[0] as Target;
    const wideSize = sizes[0] as { w: number; h: number };
    gl.useProgram(resolve.handle);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, wide.tex);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, hdr.tex);
    const lattice = options.lattice;
    resolve
      .i1("uHdr", 0)
      .i1("uBloom", 1)
      .f4("uMap", bw / hdr.w, bh / hdr.h, wideSize.w / wide.w, wideSize.h / wide.h)
      .f4("uTone", options.dark ? 1 : 0, options.exposure ?? 1, options.bloom ?? 0.6, options.dpr)
      .f4("uLattice", lattice?.pitch ?? 0, lattice?.radius ?? 0, lattice?.rest ?? 0, lattice?.lit ?? 0)
      .f3("uLatticeColor", lattice?.color ?? [0, 0, 0])
      .f2("uSize", options.cssW, options.cssH)
      .i1("uCardCount", options.cards ? Math.min(24, options.cards.length / 4) : 0);
    if (options.cards && options.cards.length > 0) resolve.fv4("uCards", options.cards);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return true;
  }

  private armRelease(): void {
    if (this.releaseTimer !== null) return;
    const check = () => {
      this.releaseTimer = null;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const idle = now - this.lastPaint;
      if (idle >= RELEASE_TARGETS_MS) this.releaseTargets();
      if (idle >= RELEASE_CANVAS_MS) {
        this.releaseCanvas();
        return;
      }
      this.schedule(check, idle >= RELEASE_TARGETS_MS ? RELEASE_CANVAS_MS - idle : RELEASE_TARGETS_MS - idle);
    };
    this.schedule(check, RELEASE_TARGETS_MS);
  }

  private schedule(fn: () => void, ms: number): void {
    this.releaseTimer = setTimeout(fn, Math.max(250, ms + 50));
    (this.releaseTimer as unknown as { unref?: () => void }).unref?.();
  }

  private releaseTargets(): void {
    const gl = this.context;
    if (gl && !gl.isContextLost()) {
      for (const t of this.targets.values()) {
        gl.deleteFramebuffer(t.fbo);
        gl.deleteTexture(t.tex);
      }
    }
    this.targets.clear();
    renderScheduler.recordGpuMetrics(0, this.bytes);
  }

  private releaseCanvas(): void {
    if (!this.canvas) return;
    this.canvas.width = 1;
    this.canvas.height = 1;
    renderScheduler.recordGpuMetrics(0, this.bytes);
  }
}

export const photonStage = new PhotonStage();
