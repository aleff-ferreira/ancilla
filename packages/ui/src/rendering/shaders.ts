import {
  acquireSharedWebGPUContext,
  getSharedWebGPUContextSync,
  type GPUBufferLike,
  type GPUCanvasContextLike,
  type GPUDeviceLike,
  type RenderTier,
} from "./capabilities.js";
import { renderScheduler, type QualityTier } from "./scheduler.js";

export type SdfVariant = "halo" | "optic" | "cipher" | "stage";
export type SdfMood = "idle" | "working" | "attention" | "delight" | "concern" | "asleep";

export interface SigilUniformState {
  width: number;
  height: number;
  timeSec: number;
  variant: SdfVariant;
  hueDeg: number;
  glow: number; // 0..1
  detail: number; // 0..3
  mood: SdfMood;
  gazeX: number; // -1..1
  gazeY: number; // -1..1
  micRms: number; // 0..1
  voiceRms: number; // 0..1
  darkTheme: boolean;
  qualityScale?: number; // 0.35..1.0
  formIndex?: number; // 0..4
  optic?: { readonly cx: number; readonly cy: number; readonly r: number };
  spectrum?: ArrayLike<number>;
}

export interface CompanionStagePointerGaze {
  readonly x: number;
  readonly y: number;
  readonly current?: { readonly x: number; readonly y: number };
}

export interface CompanionStageUniforms {
  readonly timeSec: number;
  readonly stageVariant: SdfVariant;
  readonly detail: number;
  readonly moodIndex: number;
  readonly formIndex: number;
  readonly hueDeg: number;
  readonly energy: number;
  readonly voiceLevel: number;
  readonly gaze: CompanionStagePointerGaze;
  readonly optic?: { readonly cx: number; readonly cy: number; readonly r: number };
  readonly spectrum?: Float32Array | readonly number[];
  readonly quality: QualityTier;
  readonly darkTheme: boolean;
  readonly reducedMotion: boolean;
}

export const SIGIL_UNIFORM_FLOATS = 28; // 112 bytes (7 x vec4, std140 / WGSL 16-byte aligned)

const MAX_OFFSCREEN_DIM = 512;
const COMPACT_OFFSCREEN_DIM = 256;
const MAX_TILE_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CANVAS_POOL = 64;
const WEBGPU_UNIFORM_RING_SLOTS = 16;

const VARIANT_CODE: Record<SdfVariant, number> = {
  halo: 0,
  optic: 1,
  cipher: 2,
  stage: 3,
};

const MOOD_LIST: readonly SdfMood[] = [
  "idle",
  "working",
  "attention",
  "delight",
  "concern",
  "asleep",
];

const MOOD_CODE: Record<SdfMood, number> = {
  idle: 0,
  working: 1,
  attention: 2,
  delight: 3,
  concern: 4,
  asleep: 5,
};

function finiteOr(n: number | undefined, fallback: number): number {
  return n !== undefined && Number.isFinite(n) ? n : fallback;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function clampQualityScale(scale: number | undefined): number {
  if (scale === undefined || !Number.isFinite(scale)) return 1.0;
  return Math.max(0.35, Math.min(1.0, scale));
}

export function qualityTierToScale(quality: QualityTier): number {
  if (quality === "low") return 0.42;
  if (quality === "medium") return 0.67;
  return 1.0;
}

function linearToSrgb(c: number): number {
  const v = clamp01(c);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/**
 * Converts perceptual OKLCH `(L in 0..1, C in 0..0.4, H in degrees)` to clamped sRGB `[r, g, b]` in `0..1`.
 */
export function oklchToRgb(l: number, c: number, hDeg: number): [number, number, number] {
  const safeL = finiteOr(l, 0.5);
  const safeC = finiteOr(c, 0);
  const safeH = finiteOr(hDeg, 0);
  const hRad = (safeH * Math.PI) / 180;
  const a = safeC * Math.cos(hRad);
  const b = safeC * Math.sin(hRad);

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  const rLin = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const gLin = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const bLin = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;

  return [linearToSrgb(rLin), linearToSrgb(gLin), linearToSrgb(bLin)];
}

export function oklchToCss(l: number, c: number, hDeg: number, alpha = 1): string {
  const [r, g, b] = oklchToRgb(l, c, hDeg);
  const ri = Math.round(r * 255);
  const gi = Math.round(g * 255);
  const bi = Math.round(b * 255);
  if (alpha >= 0.999) return `rgb(${ri}, ${gi}, ${bi})`;
  return `rgba(${ri}, ${gi}, ${bi}, ${clamp01(alpha).toFixed(3)})`;
}

export interface SigilPalette {
  primary: string;
  secondary: string;
  hot: string;
  deep: string;
  bloom: string;
  rim: string;
  primaryRgb: [number, number, number];
  secondaryRgb: [number, number, number];
  hotRgb: [number, number, number];
}

export function hueToSigilPalette(hueDeg: number, glow01: number, darkTheme = true): SigilPalette {
  const g = clamp01(glow01);
  const lBase = darkTheme ? 0.76 + g * 0.1 : 0.56 + g * 0.08;
  const cBase = 0.14 + g * 0.05;
  const primaryRgb = oklchToRgb(lBase, cBase, hueDeg);
  const secondaryRgb = oklchToRgb(lBase - 0.12, cBase * 0.9, (hueDeg + 28) % 360);
  const hotRgb = oklchToRgb(0.95, 0.06, hueDeg);
  return {
    primary: oklchToCss(lBase, cBase, hueDeg),
    secondary: oklchToCss(lBase - 0.12, cBase * 0.9, (hueDeg + 28) % 360),
    hot: oklchToCss(0.95, 0.06, hueDeg),
    deep: oklchToCss(darkTheme ? 0.24 : 0.34, 0.06, hueDeg),
    bloom: oklchToCss(lBase, cBase * 0.85, hueDeg, 0.22 + g * 0.22),
    rim: oklchToCss(0.96, 0.04, hueDeg, darkTheme ? 0.75 : 0.62),
    primaryRgb,
    secondaryRgb,
    hotRgb,
  };
}

/**
 * Packs uniform parameters into a 28-float (`112`-byte) buffer shared by WebGL2 uniforms and WebGPU.
 * Layout:
 * [0..3]: width, height, timeSec, variantCode
 * [4..7]: rPrimary, gPrimary, bPrimary, glow
 * [8..11]: rSecondary, gSecondary, bSecondary, detail
 * [12..15]: moodCode, gazeX, gazeY, audioEnergy
 * [16..19]: qualityScale (0.35..1.0), formIndex (0..4), opticCxNorm, opticCyNorm
 * [20..23]: spectrum bands 0..3
 * [24..27]: spectrum bands 4..7
 */
export function writeSigilUniforms(out: Float32Array, state: SigilUniformState): Float32Array {
  const glow = clamp01(state.glow);
  const safeHue = finiteOr(state.hueDeg, 0);
  const safeDetail = Math.max(0, Math.min(3, finiteOr(state.detail, 0)));
  const [pr, pg, pb] = oklchToRgb(state.darkTheme ? 0.78 + glow * 0.08 : 0.56 + glow * 0.08, 0.15 + glow * 0.05, safeHue);
  const [sr, sg, sb] = oklchToRgb(state.darkTheme ? 0.64 : 0.48, 0.13, (safeHue + 26) % 360);

  out[0] = Math.max(1, finiteOr(state.width, 1));
  out[1] = Math.max(1, finiteOr(state.height, 1));
  out[2] = finiteOr(state.timeSec, 0);
  out[3] = finiteOr(VARIANT_CODE[state.variant], 0);

  out[4] = clamp01(pr);
  out[5] = clamp01(pg);
  out[6] = clamp01(pb);
  out[7] = glow;

  out[8] = clamp01(sr);
  out[9] = clamp01(sg);
  out[10] = clamp01(sb);
  out[11] = safeDetail;

  out[12] = finiteOr(MOOD_CODE[state.mood], 0);
  out[13] = Math.max(-1, Math.min(1, finiteOr(state.gazeX, 0)));
  out[14] = Math.max(-1, Math.min(1, finiteOr(state.gazeY, 0)));
  out[15] = clamp01(Math.max(clamp01(state.voiceRms), clamp01(state.micRms) * 0.85));

  if (out.length >= 20) {
    out[16] = clampQualityScale(state.qualityScale);
    out[17] = Math.max(0, Math.min(4, finiteOr(state.formIndex, VARIANT_CODE[state.variant] ?? 0)));
    out[18] = state.optic ? Math.max(-1, Math.min(1, (finiteOr(state.optic.cx, 80) - 80) / 80)) : 0;
    out[19] = state.optic ? Math.max(-1, Math.min(1, (finiteOr(state.optic.cy, 80) - 80) / 80)) : 0;
  }

  if (out.length >= 28) {
    const spec = state.spectrum;
    for (let i = 0; i < 8; i++) {
      out[20 + i] = spec && i < spec.length ? clamp01(spec[i] ?? 0) : 0;
    }
  }

  return out;
}

const SCRATCH_UNIFORM_PAD = new Float32Array(SIGIL_UNIFORM_FLOATS);

function normalizeUniformBuffer(uniforms: Float32Array): Float32Array {
  if (uniforms.length >= SIGIL_UNIFORM_FLOATS) return uniforms;
  SCRATCH_UNIFORM_PAD.fill(0);
  SCRATCH_UNIFORM_PAD.set(uniforms.subarray(0, Math.min(uniforms.length, SIGIL_UNIFORM_FLOATS)));
  if (uniforms.length <= 16) {
    SCRATCH_UNIFORM_PAD[16] = 1.0;
    SCRATCH_UNIFORM_PAD[17] = uniforms[3] ?? 0;
  } else {
    SCRATCH_UNIFORM_PAD[16] = clampQualityScale(uniforms[16]);
  }
  return SCRATCH_UNIFORM_PAD;
}

export const FULLSCREEN_QUAD_GLSL_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

export const SIGIL_STAGE_GLSL_FS = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform vec4 uGeom;   // width, height, timeSec, variant (0=halo,1=optic,2=cipher,3=stage)
uniform vec4 uColA;   // primary rgb, glow
uniform vec4 uColB;   // secondary rgb, detail
uniform vec4 uState;  // mood, gazeX, gazeY, audio
uniform vec4 uOptic;  // qualityScale, formIndex, opticCx, opticCy
uniform vec4 uSpecA;  // bands 0..3
uniform vec4 uSpecB;  // bands 4..7

mat2 rot(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

float sdTorus(vec3 p, vec2 t) {
  vec2 q = vec2(length(p.xz) - t.x, p.y);
  return length(q) - t.y;
}

float sdSphere(vec3 p, float r) {
  return length(p) - r;
}

float sdOctahedron(vec3 p, float s) {
  p = abs(p);
  return (p.x + p.y + p.z - s) * 0.57735027;
}

float sdRoundBox(vec3 p, vec3 b, float r) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

float sampleSpectrum(float angle, vec4 specA, vec4 specB) {
  float u = fract((angle + 3.14159265) / 6.2831853) * 8.0;
  float idx = floor(u);
  float f = u - idx;
  float b0 = idx < 1.0 ? specA.x : idx < 2.0 ? specA.y : idx < 3.0 ? specA.z : idx < 4.0 ? specA.w
           : idx < 5.0 ? specB.x : idx < 6.0 ? specB.y : idx < 7.0 ? specB.z : specB.w;
  float idxNext = mod(idx + 1.0, 8.0);
  float b1 = idxNext < 1.0 ? specA.x : idxNext < 2.0 ? specA.y : idxNext < 3.0 ? specA.z : idxNext < 4.0 ? specA.w
           : idxNext < 5.0 ? specB.x : idxNext < 6.0 ? specB.y : idxNext < 7.0 ? specB.z : specB.w;
  return mix(b0, b1, f);
}

vec2 mapScene(vec3 p, float variant, float t, float detail, float mood, vec2 gaze, float audio, vec4 specA, vec4 specB) {
  float speed = (mood > 0.5 && mood < 1.5) ? 1.85 : (mood > 4.5 ? 0.25 : 0.72);
  float tt = t * speed;
  float bandAmp = sampleSpectrum(atan(p.z, p.x), specA, specB) * step(0.004, audio);
  float breath = 1.0 + 0.025 * sin(t * 2.2) + audio * 0.12 + bandAmp * 0.06;

  // Apply gentle gaze parallax tilt
  p.xz *= rot(gaze.x * 0.28);
  p.yz *= rot(-gaze.y * 0.24);

  if (variant < 0.5) {
    // Halo: nested 3D precision gimbal rings + luminous core
    vec3 p1 = p;
    p1.xy *= rot(tt * 0.45);
    p1.yz *= rot(0.75 + sin(tt * 0.35) * 0.18);
    float d = sdTorus(p1, vec2(0.86 + bandAmp * 0.035, 0.026));

    vec3 p2 = p;
    p2.xz *= rot(-tt * 0.62);
    p2.xy *= rot(1.15);
    float d2 = sdTorus(p2, vec2(0.66, 0.022));
    d = min(d, d2);

    if (detail >= 1.5) {
      vec3 p3 = p;
      p3.yz *= rot(tt * 0.85);
      p3.xz *= rot(0.52);
      d = min(d, sdTorus(p3, vec2(0.47, 0.018)));
    }
    if (detail >= 2.5) {
      vec3 p4 = p;
      p4.xy *= rot(-tt * 1.1);
      d = min(d, sdTorus(p4, vec2(0.32, 0.015)));
    }
    float core = sdSphere(p, 0.155 * breath);
    float matId = core < d ? 1.0 : 0.0;
    return vec2(smin(d, core, 0.025), matId);
  } else if (variant < 1.5) {
    // Optic: precision gimbal housing + aperture bezel + iris collar + sharp pupil
    vec3 q = p;
    q.yz *= rot(1.5708);
    float housing = sdTorus(q, vec2(0.84, 0.048));
    float innerRim = sdTorus(q - vec3(0.0, 0.05, 0.0), vec2(0.62, 0.026));
    float irisCollar = sdTorus(q - vec3(0.0, 0.08, 0.0), vec2(0.36 + bandAmp * 0.025, 0.016));
    float dome = sdSphere(p - vec3(0.0, 0.0, -0.18), 0.52);
    float pupilPos = sdSphere(p - vec3(gaze.x * 0.14, -gaze.y * 0.14, 0.34), 0.14 * breath);
    float body = min(housing, innerRim);
    float d = min(smin(body, max(dome, -pupilPos * 0.45), 0.02), irisCollar);
    float matId = (pupilPos < 0.05 || irisCollar < 0.02) ? 1.0 : 0.0;
    return vec2(min(d, pupilPos), matId);
  } else if (variant < 2.5) {
    // Cipher: crisp faceted octahedron/prism core + outer harmonic orbit ring
    vec3 q = p;
    q.xz *= rot(tt * 0.55);
    q.xy *= rot(0.38 + sin(tt * 0.4) * 0.12);
    float shard = sdOctahedron(q, 0.54 * breath);
    float boxCut = sdRoundBox(q, vec3(0.33, 0.33, 0.33), 0.025);
    float crystal = mix(shard, max(shard, boxCut), 0.4 + 0.08 * detail);

    vec3 r1 = p;
    r1.yz *= rot(1.22 + sin(tt * 0.5) * 0.22);
    r1.xz *= rot(-tt * 0.7);
    float ring = sdTorus(r1, vec2(0.86 + bandAmp * 0.03, 0.020));
    float matId = crystal < ring ? 1.0 : 0.0;
    return vec2(min(crystal, ring), matId);
  } else {
    // Volumetric pedestal disc stage for 2.5D companion cutouts
    vec3 q = p - vec3(0.0, -0.52, 0.0);
    float pad = sdTorus(q, vec2(0.76, 0.028));
    float disc = length(vec2(max(0.0, length(q.xz) - 0.72), q.y)) - 0.018;
    float haloRing = sdTorus(q - vec3(0.0, 0.04, 0.0), vec2(0.88 + audio * 0.08 + bandAmp * 0.04, 0.014));
    float d = min(min(pad, disc), haloRing);
    float matId = haloRing < disc ? 1.0 : 0.0;
    return vec2(d, matId);
  }
}

vec3 calcNormal(vec3 p, float variant, float t, float detail, float mood, vec2 gaze, float audio, vec4 specA, vec4 specB) {
  vec2 e = vec2(0.0025, -0.0025);
  vec3 nRaw =
    e.xyy * mapScene(p + e.xyy, variant, t, detail, mood, gaze, audio, specA, specB).x +
    e.yyx * mapScene(p + e.yyx, variant, t, detail, mood, gaze, audio, specA, specB).x +
    e.yxy * mapScene(p + e.yxy, variant, t, detail, mood, gaze, audio, specA, specB).x +
    e.xxx * mapScene(p + e.xxx, variant, t, detail, mood, gaze, audio, specA, specB).x;
  float nLen = length(nRaw);
  return nLen > 1e-5 ? (nRaw / nLen) : vec3(0.0, 0.0, 1.0);
}

float calcAO(vec3 pos, vec3 nor, float variant, float t, float detail, float mood, vec2 gaze, float audio, vec4 specA, vec4 specB) {
  float occ = 0.0;
  float sca = 1.0;
  for (int i = 0; i < 4; i++) {
    float h = 0.02 + 0.065 * float(i);
    float d = mapScene(pos + h * nor, variant, t, detail, mood, gaze, audio, specA, specB).x;
    occ += (h - d) * sca;
    sca *= 0.65;
  }
  return clamp(1.0 - 1.65 * occ, 0.24, 1.0);
}

float calcSoftShadow(vec3 ro, vec3 rd, float mint, float maxt, float k, float variant, float t, float detail, float mood, vec2 gaze, float audio, vec4 specA, vec4 specB) {
  float res = 1.0;
  float dist = mint;
  for (int i = 0; i < 10; i++) {
    float h = mapScene(ro + rd * dist, variant, t, detail, mood, gaze, audio, specA, specB).x;
    if (h < 0.002) return 0.30;
    res = min(res, k * h / max(dist, 0.01));
    dist += clamp(h, 0.03, 0.22);
    if (dist > maxt) break;
  }
  return clamp(res, 0.30, 1.0);
}

void main() {
  float aspect = uGeom.x / max(1.0, uGeom.y);
  vec2 uv = (vUv * 2.0 - 1.0) * vec2(aspect, 1.0);
  float r2 = dot(uv, uv);
  if (r2 > 1.35) {
    fragColor = vec4(0.0);
    return;
  }

  float t = uGeom.z;
  float variant = uGeom.w;
  vec3 primary = uColA.rgb;
  float glow = uColA.a;
  vec3 secondary = uColB.rgb;
  float detail = uColB.a;
  float mood = uState.x;
  vec2 gaze = uState.yz;
  float audio = uState.w;
  float qScale = clamp(uOptic.x > 0.01 ? uOptic.x : 1.0, 0.35, 1.0);
  int maxSteps = qScale > 0.8 ? 48 : (qScale > 0.55 ? 32 : 20);
  float resMin = max(1.0, min(uGeom.x, uGeom.y));
  float aa = max(0.004, 1.8 / resMin);

  vec3 ro = vec3(0.0, 0.08, 2.75);
  vec3 rd = normalize(vec3(uv, -2.05));

  float dist = 0.0;
  float minD = 10.0;
  float bestDist = 0.0;
  float minMatId = 0.0;
  float matId = 0.0;
  bool hit = false;

  for (int i = 0; i < 48; i++) {
    if (i >= maxSteps) break;
    vec3 p = ro + rd * dist;
    vec2 res = mapScene(p, variant, t, detail, mood, gaze, audio, uSpecA, uSpecB);
    if (res.x < minD) {
      minD = res.x;
      bestDist = dist;
      minMatId = res.y;
    }
    if (res.x < 0.0025) {
      matId = res.y;
      hit = true;
      break;
    }
    if (dist > 5.0) break;
    dist += res.x * 0.92;
  }

  // Crisp tight rim bloom around SDF geometry (avoids cloudy halos)
  float haloGlow = exp(-minD * 14.5) * (0.14 + glow * 0.24 + audio * 0.22);
  vec3 col = mix(secondary, primary, 0.7) * haloGlow;
  float alpha = clamp(haloGlow * 0.72, 0.0, 0.62);

  float cov = hit ? 1.0 : smoothstep(0.0025 + aa, 0.0025, minD);
  if (hit || cov > 0.01) {
    vec3 p = ro + rd * (hit ? dist : bestDist);
    float surfMat = hit ? matId : minMatId;
    vec3 n = calcNormal(p, variant, t, detail, mood, gaze, audio, uSpecA, uSpecB);
    vec3 v = -rd;
    vec3 l = normalize(vec3(-0.58, 0.72, 0.62)); // Upper-left 135 deg key light
    vec3 h = normalize(l + v);

    float ndotl = clamp(dot(n, l), 0.0, 1.0);
    float ndotv = clamp(dot(n, v), 0.0, 1.0);
    float ndoth = clamp(dot(n, h), 0.0, 1.0);

    float ao = calcAO(p, n, variant, t, detail, mood, gaze, audio, uSpecA, uSpecB);
    float shadow = qScale > 0.55
      ? calcSoftShadow(p + n * 0.006, l, 0.02, 1.4, 8.0, variant, t, detail, mood, gaze, audio, uSpecA, uSpecB)
      : 1.0;

    float fresnel = 0.04 + 0.96 * pow(max(0.0, 1.0 - ndotv), 4.5);
    float spec = pow(ndoth, 72.0) * 1.05 * shadow;
    // Calibrated Fresnel chromatic rim dispersion
    vec3 dispersionTint = mix(vec3(1.0), vec3(1.06, 0.99, 0.94) * (0.85 + 0.15 * n.x), fresnel);
    vec3 rimColor = mix(primary, vec3(1.0), 0.58) * dispersionTint;

    vec3 baseCol = mix(secondary * 0.24, primary * 0.76, surfMat);
    vec3 lit = baseCol * (0.28 * ao + 0.85 * ndotl * shadow * ao);
    lit += rimColor * fresnel * (0.76 + glow * 0.52) * ao;
    lit += vec3(1.0) * spec * 0.9;
    if (surfMat > 0.5) {
      lit += primary * (0.48 + glow * 0.48 + audio * 0.5);
    }

    col = mix(col, lit, cov * 0.98);
    alpha = max(alpha, cov * 0.98);
  }

  float edgeFade = 1.0 - smoothstep(0.86, 1.15, length(uv));
  alpha = clamp(alpha * edgeFade, 0.0, 1.0);
  col = clamp(col * edgeFade, vec3(0.0), vec3(1.0));
  fragColor = vec4(col * alpha, alpha);
}
`;

export const SIGIL_STAGE_WGSL = `
struct SigilUniforms {
  geom: vec4<f32>,   // width, height, timeSec, variant
  colA: vec4<f32>,   // primary rgb, glow
  colB: vec4<f32>,   // secondary rgb, detail
  state: vec4<f32>,  // mood, gazeX, gazeY, audio
  optic: vec4<f32>,  // qualityScale, formIndex, opticCx, opticCy
  specA: vec4<f32>,  // bands 0..3
  specB: vec4<f32>,  // bands 4..7
};

@group(0) @binding(0) var<uniform> u: SigilUniforms;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var out: VsOut;
  let x = select(-1.0, 3.0, idx == 1u);
  let y = select(-1.0, 3.0, idx == 2u);
  out.pos = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x, y) * 0.5 + 0.5;
  return out;
}

fn rot2(a: f32) -> mat2x2<f32> {
  let c = cos(a);
  let s = sin(a);
  return mat2x2<f32>(c, -s, s, c);
}

fn sdTorus(p: vec3<f32>, t: vec2<f32>) -> f32 {
  let q = vec2<f32>(length(p.xz) - t.x, p.y);
  return length(q) - t.y;
}

fn sdSphere(p: vec3<f32>, r: f32) -> f32 {
  return length(p) - r;
}

fn sdOctahedron(p: vec3<f32>, s: f32) -> f32 {
  let q = abs(p);
  return (q.x + q.y + q.z - s) * 0.57735027;
}

fn sdRoundBox(p: vec3<f32>, b: vec3<f32>, r: f32) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

fn smin(a: f32, b: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

fn sampleSpectrum(angle: f32) -> f32 {
  let uCoord = fract((angle + 3.14159265) / 6.2831853) * 8.0;
  let idx = floor(uCoord);
  let f = uCoord - idx;
  var b0: f32 = u.specB.w;
  if (idx < 1.0) { b0 = u.specA.x; }
  else if (idx < 2.0) { b0 = u.specA.y; }
  else if (idx < 3.0) { b0 = u.specA.z; }
  else if (idx < 4.0) { b0 = u.specA.w; }
  else if (idx < 5.0) { b0 = u.specB.x; }
  else if (idx < 6.0) { b0 = u.specB.y; }
  else if (idx < 7.0) { b0 = u.specB.z; }
  let idxNext = (idx + 1.0) % 8.0;
  var b1: f32 = u.specB.w;
  if (idxNext < 1.0) { b1 = u.specA.x; }
  else if (idxNext < 2.0) { b1 = u.specA.y; }
  else if (idxNext < 3.0) { b1 = u.specA.z; }
  else if (idxNext < 4.0) { b1 = u.specA.w; }
  else if (idxNext < 5.0) { b1 = u.specB.x; }
  else if (idxNext < 6.0) { b1 = u.specB.y; }
  else if (idxNext < 7.0) { b1 = u.specB.z; }
  return mix(b0, b1, f);
}

fn mapScene(pIn: vec3<f32>) -> vec2<f32> {
  let t = u.geom.z;
  let variant = u.geom.w;
  let detail = u.colB.w;
  let mood = u.state.x;
  let gaze = u.state.yz;
  let audio = u.state.w;

  let speed = select(select(0.72, 1.85, mood > 0.5 && mood < 1.5), 0.25, mood > 4.5);
  let tt = t * speed;
  let bandAmp = sampleSpectrum(atan2(pIn.z, pIn.x)) * step(0.004, audio);
  let breath = 1.0 + 0.025 * sin(t * 2.2) + audio * 0.12 + bandAmp * 0.06;

  var p = pIn;
  let rx = rot2(gaze.x * 0.28);
  let p_xz = rx * p.xz;
  p.x = p_xz.x;
  p.z = p_xz.y;
  let ry = rot2(-gaze.y * 0.24);
  let p_yz = ry * p.yz;
  p.y = p_yz.x;
  p.z = p_yz.y;

  if (variant < 0.5) {
    var p1 = p;
    let r1a = rot2(tt * 0.45) * p1.xy;
    p1.x = r1a.x; p1.y = r1a.y;
    let r1b = rot2(0.75 + sin(tt * 0.35) * 0.18) * p1.yz;
    p1.y = r1b.x; p1.z = r1b.y;
    var d = sdTorus(p1, vec2<f32>(0.86 + bandAmp * 0.035, 0.026));

    var p2 = p;
    let r2a = rot2(-tt * 0.62) * p2.xz;
    p2.x = r2a.x; p2.z = r2a.y;
    let r2b = rot2(1.15) * p2.xy;
    p2.x = r2b.x; p2.y = r2b.y;
    d = min(d, sdTorus(p2, vec2<f32>(0.66, 0.022)));

    if (detail >= 1.5) {
      var p3 = p;
      let r3a = rot2(tt * 0.85) * p3.yz;
      p3.y = r3a.x; p3.z = r3a.y;
      let r3b = rot2(0.52) * p3.xz;
      p3.x = r3b.x; p3.z = r3b.y;
      d = min(d, sdTorus(p3, vec2<f32>(0.47, 0.018)));
    }
    if (detail >= 2.5) {
      var p4 = p;
      let r4a = rot2(-tt * 1.1) * p4.xy;
      p4.x = r4a.x; p4.y = r4a.y;
      d = min(d, sdTorus(p4, vec2<f32>(0.32, 0.015)));
    }
    let core = sdSphere(p, 0.155 * breath);
    let matId = select(0.0, 1.0, core < d);
    return vec2<f32>(smin(d, core, 0.025), matId);
  } else if (variant < 1.5) {
    var q = p;
    let rq = rot2(1.5708) * q.yz;
    q.y = rq.x; q.z = rq.y;
    let housing = sdTorus(q, vec2<f32>(0.84, 0.048));
    let innerRim = sdTorus(q - vec3<f32>(0.0, 0.05, 0.0), vec2<f32>(0.62, 0.026));
    let irisCollar = sdTorus(q - vec3<f32>(0.0, 0.08, 0.0), vec2<f32>(0.36 + bandAmp * 0.025, 0.016));
    let dome = sdSphere(p - vec3<f32>(0.0, 0.0, -0.18), 0.52);
    let pupil = sdSphere(p - vec3<f32>(gaze.x * 0.14, -gaze.y * 0.14, 0.34), 0.14 * breath);
    let body = min(housing, innerRim);
    let d = min(smin(body, max(dome, -pupil * 0.45), 0.02), irisCollar);
    let matId = select(0.0, 1.0, pupil < 0.05 || irisCollar < 0.02);
    return vec2<f32>(min(d, pupil), matId);
  } else if (variant < 2.5) {
    var q = p;
    let rq1 = rot2(tt * 0.55) * q.xz;
    q.x = rq1.x; q.z = rq1.y;
    let rq2 = rot2(0.38 + sin(tt * 0.4) * 0.12) * q.xy;
    q.x = rq2.x; q.y = rq2.y;
    let shard = sdOctahedron(q, 0.54 * breath);
    let boxCut = sdRoundBox(q, vec3<f32>(0.33, 0.33, 0.33), 0.025);
    let crystal = mix(shard, max(shard, boxCut), 0.4 + 0.08 * detail);

    var r1 = p;
    let rr1 = rot2(1.22 + sin(tt * 0.5) * 0.22) * r1.yz;
    r1.y = rr1.x; r1.z = rr1.y;
    let rr2 = rot2(-tt * 0.7) * r1.xz;
    r1.x = rr2.x; r1.z = rr2.y;
    let ring = sdTorus(r1, vec2<f32>(0.86 + bandAmp * 0.03, 0.020));
    let matId = select(0.0, 1.0, crystal < ring);
    return vec2<f32>(min(crystal, ring), matId);
  } else {
    let q = p - vec3<f32>(0.0, -0.52, 0.0);
    let pad = sdTorus(q, vec2<f32>(0.76, 0.028));
    let disc = length(vec2<f32>(max(0.0, length(q.xz) - 0.72), q.y)) - 0.018;
    let haloRing = sdTorus(q - vec3<f32>(0.0, 0.04, 0.0), vec2<f32>(0.88 + audio * 0.08 + bandAmp * 0.04, 0.014));
    let d = min(min(pad, disc), haloRing);
    let matId = select(0.0, 1.0, haloRing < disc);
    return vec2<f32>(d, matId);
  }
}

fn calcNormal(p: vec3<f32>) -> vec3<f32> {
  let e = vec2<f32>(0.0025, -0.0025);
  let nRaw =
    e.xyy * mapScene(p + e.xyy).x +
    e.yyx * mapScene(p + e.yyx).x +
    e.yxy * mapScene(p + e.yxy).x +
    e.xxx * mapScene(p + e.xxx).x;
  let nLen = length(nRaw);
  return select(vec3<f32>(0.0, 0.0, 1.0), nRaw / max(nLen, 1e-5), nLen > 1e-5);
}

fn calcAO(pos: vec3<f32>, nor: vec3<f32>) -> f32 {
  var occ: f32 = 0.0;
  var sca: f32 = 1.0;
  for (var i: i32 = 0; i < 4; i = i + 1) {
    let h = 0.02 + 0.065 * f32(i);
    let d = mapScene(pos + h * nor).x;
    occ = occ + (h - d) * sca;
    sca = sca * 0.65;
  }
  return clamp(1.0 - 1.65 * occ, 0.24, 1.0);
}

fn calcSoftShadow(ro: vec3<f32>, rd: vec3<f32>, mint: f32, maxt: f32, k: f32) -> f32 {
  var res: f32 = 1.0;
  var dist: f32 = mint;
  for (var i: i32 = 0; i < 10; i = i + 1) {
    let h = mapScene(ro + rd * dist).x;
    if (h < 0.002) { return 0.30; }
    res = min(res, k * h / max(dist, 0.01));
    dist = dist + clamp(h, 0.03, 0.22);
    if (dist > maxt) { break; }
  }
  return clamp(res, 0.30, 1.0);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let aspect = u.geom.x / max(1.0, u.geom.y);
  let uv = (in.uv * 2.0 - 1.0) * vec2<f32>(aspect, 1.0);
  if (dot(uv, uv) > 1.35) {
    return vec4<f32>(0.0);
  }

  let primary = u.colA.rgb;
  let glow = u.colA.w;
  let secondary = u.colB.rgb;
  let audio = u.state.w;
  let qScale = clamp(select(1.0, u.optic.x, u.optic.x > 0.01), 0.35, 1.0);
  let maxSteps = select(select(20, 32, qScale > 0.55), 48, qScale > 0.8);
  let resMin = max(1.0, min(u.geom.x, u.geom.y));
  let aa = max(0.004, 1.8 / resMin);

  let ro = vec3<f32>(0.0, 0.08, 2.75);
  let rd = normalize(vec3<f32>(uv, -2.05));

  var dist: f32 = 0.0;
  var minD: f32 = 10.0;
  var bestDist: f32 = 0.0;
  var minMatId: f32 = 0.0;
  var matId: f32 = 0.0;
  var hit: bool = false;

  for (var i: i32 = 0; i < 48; i = i + 1) {
    if (i >= maxSteps) { break; }
    let p = ro + rd * dist;
    let res = mapScene(p);
    if (res.x < minD) {
      minD = res.x;
      bestDist = dist;
      minMatId = res.y;
    }
    if (res.x < 0.0025) {
      matId = res.y;
      hit = true;
      break;
    }
    if (dist > 5.0) { break; }
    dist = dist + res.x * 0.92;
  }

  let haloGlow = exp(-minD * 14.5) * (0.14 + glow * 0.24 + audio * 0.22);
  var col = mix(secondary, primary, 0.7) * haloGlow;
  var alpha = clamp(haloGlow * 0.72, 0.0, 0.62);

  let cov = select(smoothstep(0.0025 + aa, 0.0025, minD), 1.0, hit);
  if (hit || cov > 0.01) {
    let p = ro + rd * select(bestDist, dist, hit);
    let surfMat = select(minMatId, matId, hit);
    let n = calcNormal(p);
    let v = -rd;
    let l = normalize(vec3<f32>(-0.58, 0.72, 0.62));
    let h = normalize(l + v);
    let ndotl = clamp(dot(n, l), 0.0, 1.0);
    let ndotv = clamp(dot(n, v), 0.0, 1.0);
    let ndoth = clamp(dot(n, h), 0.0, 1.0);

    let ao = calcAO(p, n);
    let shadow = select(1.0, calcSoftShadow(p + n * 0.006, l, 0.02, 1.4, 8.0), qScale > 0.55);

    let fresnel = 0.04 + 0.96 * pow(max(0.0, 1.0 - ndotv), 4.5);
    let spec = pow(ndoth, 72.0) * 1.05 * shadow;
    let dispersionTint = mix(vec3<f32>(1.0), vec3<f32>(1.06, 0.99, 0.94) * (0.85 + 0.15 * n.x), fresnel);
    let rimColor = mix(primary, vec3<f32>(1.0), 0.58) * dispersionTint;

    let baseCol = mix(secondary * 0.24, primary * 0.76, surfMat);
    var lit = baseCol * (0.28 * ao + 0.85 * ndotl * shadow * ao);
    lit = lit + rimColor * fresnel * (0.76 + glow * 0.52) * ao;
    lit = lit + vec3<f32>(1.0) * spec * 0.9;
    if (surfMat > 0.5) {
      lit = lit + primary * (0.48 + glow * 0.48 + audio * 0.5);
    }
    col = mix(col, lit, cov * 0.98);
    alpha = max(alpha, cov * 0.98);
  }

  let edgeFade = 1.0 - smoothstep(0.86, 1.15, length(uv));
  alpha = clamp(alpha * edgeFade, 0.0, 1.0);
  col = clamp(col * edgeFade, vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(col * alpha, alpha);
}
`;

export interface CompiledWebGL2Program {
  readonly program: WebGLProgram;
  readonly uGeom: WebGLUniformLocation | null;
  readonly uColA: WebGLUniformLocation | null;
  readonly uColB: WebGLUniformLocation | null;
  readonly uState: WebGLUniformLocation | null;
  readonly uOptic: WebGLUniformLocation | null;
  readonly uSpecA: WebGLUniformLocation | null;
  readonly uSpecB: WebGLUniformLocation | null;
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function compileWebGL2Program(
  gl: WebGL2RenderingContext,
  vertexSource = FULLSCREEN_QUAD_GLSL_VS,
  fragmentSource = SIGIL_STAGE_GLSL_FS,
): CompiledWebGL2Program | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  if (!vs) return null;
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!fs) {
    gl.deleteShader(vs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  return {
    program,
    uGeom: gl.getUniformLocation(program, "uGeom"),
    uColA: gl.getUniformLocation(program, "uColA"),
    uColB: gl.getUniformLocation(program, "uColB"),
    uState: gl.getUniformLocation(program, "uState"),
    uOptic: gl.getUniformLocation(program, "uOptic"),
    uSpecA: gl.getUniformLocation(program, "uSpecA"),
    uSpecB: gl.getUniformLocation(program, "uSpecB"),
  };
}

export function drawSigilWebGL2(
  gl: WebGL2RenderingContext,
  compiled: CompiledWebGL2Program,
  uniforms: Float32Array,
  backingWidth: number,
  backingHeight: number,
  viewportY = 0,
  scissor = false,
): void {
  const u = normalizeUniformBuffer(uniforms);
  gl.viewport(0, viewportY, backingWidth, backingHeight);
  if (scissor && typeof gl.scissor === "function" && typeof gl.SCISSOR_TEST === "number") {
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, viewportY, backingWidth, backingHeight);
  }
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  if (scissor && typeof gl.disable === "function" && typeof gl.SCISSOR_TEST === "number") {
    gl.disable(gl.SCISSOR_TEST);
  }
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(compiled.program);
  if (compiled.uGeom) gl.uniform4f(compiled.uGeom, u[0] ?? 1, u[1] ?? 1, u[2] ?? 0, u[3] ?? 0);
  if (compiled.uColA) gl.uniform4f(compiled.uColA, u[4] ?? 0.3, u[5] ?? 0.9, u[6] ?? 0.7, u[7] ?? 0.7);
  if (compiled.uColB) gl.uniform4f(compiled.uColB, u[8] ?? 0.2, u[9] ?? 0.7, u[10] ?? 0.9, u[11] ?? 1);
  if (compiled.uState) gl.uniform4f(compiled.uState, u[12] ?? 0, u[13] ?? 0, u[14] ?? 0, u[15] ?? 0);
  if (compiled.uOptic) gl.uniform4f(compiled.uOptic, u[16] ?? 1.0, u[17] ?? 0, u[18] ?? 0, u[19] ?? 0);
  if (compiled.uSpecA) gl.uniform4f(compiled.uSpecA, u[20] ?? 0, u[21] ?? 0, u[22] ?? 0, u[23] ?? 0);
  if (compiled.uSpecB) gl.uniform4f(compiled.uSpecB, u[24] ?? 0, u[25] ?? 0, u[26] ?? 0, u[27] ?? 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

export function disposeWebGL2Program(gl: WebGL2RenderingContext | null, compiled: CompiledWebGL2Program | null): void {
  if (!gl || !compiled) return;
  try {
    gl.deleteProgram(compiled.program);
  } catch {
    /* context already lost */
  }
}

interface CachedTileEntry {
  readonly canvas: HTMLCanvasElement;
  readonly rw: number;
  readonly rh: number;
  readonly bytes: number;
  lastAccess: number;
  stale: boolean;
}

const tileFrameCache = new Map<string, CachedTileEntry>();
const lastTileByTarget = new WeakMap<CanvasRenderingContext2D, CachedTileEntry>();
const lastRefreshFrameByTarget = new WeakMap<CanvasRenderingContext2D, number>();
const canvasPool: HTMLCanvasElement[] = [];
let tileCacheBytes = 0;
let tileAccessSeq = 0;
let currentFrameEpochKey = "";
let freshBlitsThisFrame = 0;

function acquireFreshBlitBudget(
  targetCtx: CanvasRenderingContext2D,
  activeCount: number,
  totalFrames: number,
  audio: number,
): boolean {
  const maxFresh = activeCount > 16 ? 2 : activeCount > 6 ? 4 : Infinity;
  if (maxFresh === Infinity) return true;
  const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  const epochKey = `${totalFrames}:${Math.floor(nowMs / 14)}`;
  if (epochKey !== currentFrameEpochKey) {
    currentFrameEpochKey = epochKey;
    freshBlitsThisFrame = 0;
  }
  if (freshBlitsThisFrame >= maxFresh) return false;
  const hasLastTile = lastTileByTarget.has(targetCtx);
  if (hasLastTile && audio <= 0.004) {
    const lastFrame = lastRefreshFrameByTarget.get(targetCtx) ?? -999;
    const cooldown = Math.max(4, Math.floor(activeCount / maxFresh));
    if (totalFrames - lastFrame < cooldown) {
      return false;
    }
  }
  freshBlitsThisFrame += 1;
  lastRefreshFrameByTarget.set(targetCtx, totalFrames);
  return true;
}

function evictTileCacheIfNeeded(neededBytes: number): void {
  while (tileCacheBytes + neededBytes > MAX_TILE_CACHE_BYTES && tileFrameCache.size > 0) {
    let oldestKey: string | null = null;
    let oldestSeq = Infinity;
    for (const [k, entry] of tileFrameCache) {
      if (entry.lastAccess < oldestSeq) {
        oldestSeq = entry.lastAccess;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    const evicted = tileFrameCache.get(oldestKey);
    tileFrameCache.delete(oldestKey);
    if (evicted) {
      evicted.stale = true;
      tileCacheBytes = Math.max(0, tileCacheBytes - evicted.bytes);
      if (canvasPool.length < MAX_CANVAS_POOL) {
        canvasPool.push(evicted.canvas);
      }
    }
  }
}

function buildTileCacheKey(u: Float32Array, rw: number, rh: number, activeCount: number): string {
  const mood = Math.round(u[12] ?? 0);
  const audio = u[15] ?? 0;
  const timeSec = u[2] ?? 0;
  const timeHz =
    mood === 5 && audio <= 0.004
      ? 4
      : activeCount > 12 && audio <= 0.004
        ? 8
        : activeCount > 6 && audio <= 0.004
          ? 15
          : 60;
  const tQ = Math.round(timeSec * timeHz);
  const rQ = Math.round((u[4] ?? 0) * 50);
  const gQ = Math.round((u[5] ?? 0) * 50);
  const bQ = Math.round((u[6] ?? 0) * 50);
  const glowQ = Math.round((u[7] ?? 0) * 50);
  const gxQ = Math.round((u[13] ?? 0) * 50);
  const gyQ = Math.round((u[14] ?? 0) * 50);
  const audQ = Math.round(audio * 50);
  const qQ = Math.round((u[16] ?? 1) * 20);
  const fQ = Math.round(u[17] ?? 0);
  let specQ = "0";
  if (audio > 0.004) {
    let h = 0;
    for (let i = 20; i < 28; i++) {
      h = (h * 31 + Math.round((u[i] ?? 0) * 25)) | 0;
    }
    specQ = String(h);
  }
  return `${rw}x${rh}|v${Math.round(u[3] ?? 0)}|d${Math.round(u[11] ?? 0)}|m${mood}|f${fQ}|c${rQ}_${gQ}_${bQ}_${glowQ}|t${tQ}|g${gxQ}_${gyQ}|a${audQ}_${specQ}|q${qQ}`;
}

function tryCacheTileFromCanvas(
  source: HTMLCanvasElement,
  key: string,
  rw: number,
  rh: number,
): CachedTileEntry | null {
  if (typeof document === "undefined") return null;
  const bytes = rw * rh * 4;
  if (bytes > MAX_TILE_CACHE_BYTES * 0.25) return null;
  const tileCanvas = canvasPool.pop() ?? document.createElement("canvas");
  if (!tileCanvas || typeof tileCanvas.getContext !== "function") return null;
  if (tileCanvas.width !== rw) tileCanvas.width = rw;
  if (tileCanvas.height !== rh) tileCanvas.height = rh;
  const tileCtx = tileCanvas.getContext("2d", { alpha: true });
  if (!tileCtx || typeof tileCtx.drawImage !== "function") return null;
  evictTileCacheIfNeeded(bytes);
  tileCtx.clearRect(0, 0, rw, rh);
  tileCtx.drawImage(source, 0, 0, rw, rh, 0, 0, rw, rh);
  const entry: CachedTileEntry = {
    canvas: tileCanvas,
    rw,
    rh,
    bytes,
    lastAccess: ++tileAccessSeq,
    stale: false,
  };
  tileFrameCache.set(key, entry);
  tileCacheBytes += bytes;
  return entry;
}

function drawLastTileForTarget(
  targetCtx: CanvasRenderingContext2D,
  cssWidth: number,
  cssHeight: number,
): boolean {
  const last = lastTileByTarget.get(targetCtx);
  if (!last || last.stale) return false;
  last.lastAccess = ++tileAccessSeq;
  targetCtx.clearRect(0, 0, cssWidth, cssHeight);
  targetCtx.drawImage(last.canvas, 0, 0, last.rw, last.rh, 0, 0, cssWidth, cssHeight);
  return true;
}

interface OffscreenWebGL2Blitter {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  readonly program: CompiledWebGL2Program;
  readonly vao: WebGLVertexArrayObject | null;
  lost: boolean;
}

let sharedWebGL2Blitter: OffscreenWebGL2Blitter | null = null;
let sharedWebGL2Disabled = false;

function getOrCreateOffscreenBlitter(): OffscreenWebGL2Blitter | null {
  if (sharedWebGL2Disabled || typeof document === "undefined") return null;
  if (sharedWebGL2Blitter && !sharedWebGL2Blitter.lost && !sharedWebGL2Blitter.gl.isContextLost()) {
    return sharedWebGL2Blitter;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = COMPACT_OFFSCREEN_DIM;
    canvas.height = COMPACT_OFFSCREEN_DIM;
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: true,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      powerPreference: "low-power",
    });
    if (!gl) {
      sharedWebGL2Disabled = true;
      return null;
    }
    const program = compileWebGL2Program(gl, FULLSCREEN_QUAD_GLSL_VS, SIGIL_STAGE_GLSL_FS);
    if (!program) {
      const lose = gl.getExtension("WEBGL_lose_context");
      lose?.loseContext();
      sharedWebGL2Disabled = true;
      return null;
    }
    const vao = typeof gl.createVertexArray === "function" ? gl.createVertexArray() : null;
    if (vao) gl.bindVertexArray(vao);

    const blitter: OffscreenWebGL2Blitter = { canvas, gl, program, vao, lost: false };
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      blitter.lost = true;
      sharedWebGL2Blitter = null;
    });
    sharedWebGL2Blitter = blitter;
    return blitter;
  } catch {
    sharedWebGL2Disabled = true;
    return null;
  }
}

/**
 * Renders the 3D raymarched SDF sigil using ONE shared offscreen WebGL2 context and blits
 * the result onto `targetCtx`, eliminating Chromium's ~16-context eviction limit when
 * mounting 40+ concurrent avatar canvases. Returns `false` if WebGL2 is unavailable/lost.
 */
export function renderSigilWebGL2To2D(
  targetCtx: CanvasRenderingContext2D,
  uniforms: Float32Array,
  cssWidth: number,
  cssHeight: number,
  backingWidth: number,
  backingHeight: number,
): boolean {
  if (
    !Number.isFinite(cssWidth) ||
    !Number.isFinite(cssHeight) ||
    !Number.isFinite(backingWidth) ||
    !Number.isFinite(backingHeight) ||
    cssWidth <= 0 ||
    cssHeight <= 0 ||
    backingWidth <= 0 ||
    backingHeight <= 0
  ) {
    return false;
  }
  const blitter = getOrCreateOffscreenBlitter();
  if (!blitter || blitter.lost || blitter.gl.isContextLost()) return false;
  try {
    const metrics = renderScheduler.getMetrics();
    const activeCount = metrics.activeCount;
    const fixedDim = activeCount > 6 ? COMPACT_OFFSCREEN_DIM : MAX_OFFSCREEN_DIM;
    const stageVramBytes = fixedDim * fixedDim * 4;
    const rw = Math.max(1, Math.min(fixedDim, Math.round(backingWidth)));
    const rh = Math.max(1, Math.min(fixedDim, Math.round(backingHeight)));
    const u = normalizeUniformBuffer(uniforms);
    const cacheKey = activeCount > 6 ? buildTileCacheKey(u, rw, rh, activeCount) : "";
    if (cacheKey) {
      const cached = tileFrameCache.get(cacheKey);
      if (cached) {
        cached.lastAccess = ++tileAccessSeq;
        lastTileByTarget.set(targetCtx, cached);
        targetCtx.clearRect(0, 0, cssWidth, cssHeight);
        targetCtx.drawImage(cached.canvas, 0, 0, rw, rh, 0, 0, cssWidth, cssHeight);
        renderScheduler.recordGpuMetrics(0, stageVramBytes + tileCacheBytes);
        return true;
      }
      if (!acquireFreshBlitBudget(targetCtx, activeCount, metrics.totalFrames, u[15] ?? 0)) {
        return drawLastTileForTarget(targetCtx, cssWidth, cssHeight);
      }
    }

    if (blitter.canvas.width !== fixedDim) blitter.canvas.width = fixedDim;
    if (blitter.canvas.height !== fixedDim) blitter.canvas.height = fixedDim;
    if (blitter.vao) blitter.gl.bindVertexArray(blitter.vao);
    const glY = Math.max(0, fixedDim - rh);
    drawSigilWebGL2(blitter.gl, blitter.program, u, rw, rh, glY, fixedDim > rw || fixedDim > rh);

    if (cacheKey) {
      const entry = tryCacheTileFromCanvas(blitter.canvas, cacheKey, rw, rh);
      if (entry) {
        lastTileByTarget.set(targetCtx, entry);
        targetCtx.clearRect(0, 0, cssWidth, cssHeight);
        targetCtx.drawImage(entry.canvas, 0, 0, rw, rh, 0, 0, cssWidth, cssHeight);
        renderScheduler.recordGpuMetrics(1, stageVramBytes + tileCacheBytes);
        return true;
      }
    }

    targetCtx.clearRect(0, 0, cssWidth, cssHeight);
    targetCtx.drawImage(blitter.canvas, 0, 0, rw, rh, 0, 0, cssWidth, cssHeight);
    renderScheduler.recordGpuMetrics(1, stageVramBytes + tileCacheBytes);
    return true;
  } catch {
    blitter.lost = true;
    sharedWebGL2Blitter = null;
    return false;
  }
}

interface OffscreenWebGPUBlitter {
  readonly canvas: HTMLCanvasElement;
  readonly context: GPUCanvasContextLike;
  readonly device: GPUDeviceLike;
  readonly format: string;
  readonly pipeline: unknown;
  readonly uniformBuffers: GPUBufferLike[];
  readonly bindGroups: unknown[];
  ringIndex: number;
  lost: boolean;
}

let sharedWebGPUBlitter: OffscreenWebGPUBlitter | null = null;
let sharedWebGPUInitPromise: Promise<OffscreenWebGPUBlitter | null> | null = null;

function createOffscreenWebGPUBlitterSync(
  device: GPUDeviceLike,
  format: string,
): OffscreenWebGPUBlitter | null {
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const context = canvas.getContext("webgpu") as unknown as GPUCanvasContextLike | null;
    if (!context || typeof context.configure !== "function" || typeof context.getCurrentTexture !== "function") {
      return null;
    }
    context.configure({
      device,
      format,
      alphaMode: "premultiplied",
    });

    const g = globalThis as {
      GPUShaderStage?: { VERTEX: number; FRAGMENT: number };
      GPUBufferUsage?: { UNIFORM: number; COPY_DST: number };
    };
    const shaderModule = device.createShaderModule({ code: SIGIL_STAGE_WGSL });
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: g.GPUShaderStage ? (g.GPUShaderStage.VERTEX | g.GPUShaderStage.FRAGMENT) : 0x3,
          buffer: { type: "uniform" },
        },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
    const pipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module: shaderModule, entryPoint: "vs_main" },
      fragment: {
        module: shaderModule,
        entryPoint: "fs_main",
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list" },
    });

    const uniformUsage = (g.GPUBufferUsage?.UNIFORM ?? 0x0040) | (g.GPUBufferUsage?.COPY_DST ?? 0x0008);
    const uniformBuffers: GPUBufferLike[] = [];
    const bindGroups: unknown[] = [];
    for (let i = 0; i < WEBGPU_UNIFORM_RING_SLOTS; i++) {
      const buf = device.createBuffer({
        size: SIGIL_UNIFORM_FLOATS * 4,
        usage: uniformUsage,
      });
      const bg = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [{ binding: 0, resource: { buffer: buf } }],
      });
      uniformBuffers.push(buf);
      bindGroups.push(bg);
    }

    const blitter: OffscreenWebGPUBlitter = {
      canvas,
      context,
      device,
      format,
      pipeline,
      uniformBuffers,
      bindGroups,
      ringIndex: 0,
      lost: false,
    };

    if (device.lost && typeof device.lost.then === "function") {
      void device.lost.then(
        () => {
          blitter.lost = true;
          if (sharedWebGPUBlitter === blitter) sharedWebGPUBlitter = null;
        },
        () => {
          blitter.lost = true;
          if (sharedWebGPUBlitter === blitter) sharedWebGPUBlitter = null;
        },
      );
    }
    return blitter;
  } catch {
    return null;
  }
}

function getSharedWebGPUBlitter(): OffscreenWebGPUBlitter | null {
  if (sharedWebGPUBlitter && !sharedWebGPUBlitter.lost) return sharedWebGPUBlitter;
  const syncCtx = getSharedWebGPUContextSync();
  if (syncCtx) {
    const created = createOffscreenWebGPUBlitterSync(syncCtx.device, syncCtx.format);
    if (created) {
      sharedWebGPUBlitter = created;
      return created;
    }
  }
  if (!sharedWebGPUInitPromise) {
    sharedWebGPUInitPromise = acquireSharedWebGPUContext()
      .then((shared) => {
        if (!shared) return null;
        const created = createOffscreenWebGPUBlitterSync(shared.device, shared.format);
        if (created) sharedWebGPUBlitter = created;
        return created;
      })
      .catch(() => null)
      .finally(() => {
        sharedWebGPUInitPromise = null;
      });
  }
  return null;
}

/**
 * Renders the 3D raymarched SDF stage through a single shared offscreen WebGPU canvas +
 * uniform ring buffer + bounded LRU tile frame cache (< 32 MiB VRAM), blitting onto `targetCtx`.
 */
export function renderSigilWebGPUTo2D(
  targetCtx: CanvasRenderingContext2D,
  uniforms: Float32Array,
  cssWidth: number,
  cssHeight: number,
  backingWidth: number,
  backingHeight: number,
): boolean {
  if (
    !Number.isFinite(cssWidth) ||
    !Number.isFinite(cssHeight) ||
    !Number.isFinite(backingWidth) ||
    !Number.isFinite(backingHeight) ||
    cssWidth <= 0 ||
    cssHeight <= 0 ||
    backingWidth <= 0 ||
    backingHeight <= 0
  ) {
    return false;
  }
  const u = normalizeUniformBuffer(uniforms);
  const metrics = renderScheduler.getMetrics();
  const activeCount = metrics.activeCount;
  const fixedDim = activeCount > 6 ? COMPACT_OFFSCREEN_DIM : MAX_OFFSCREEN_DIM;
  const stageVramBytes = fixedDim * fixedDim * 4;
  const rw = Math.max(1, Math.min(fixedDim, Math.round(backingWidth)));
  const rh = Math.max(1, Math.min(fixedDim, Math.round(backingHeight)));
  const cacheKey = buildTileCacheKey(u, rw, rh, activeCount);

  const cached = tileFrameCache.get(cacheKey);
  if (cached) {
    cached.lastAccess = ++tileAccessSeq;
    lastTileByTarget.set(targetCtx, cached);
    targetCtx.clearRect(0, 0, cssWidth, cssHeight);
    targetCtx.drawImage(cached.canvas, 0, 0, rw, rh, 0, 0, cssWidth, cssHeight);
    renderScheduler.recordGpuMetrics(0, stageVramBytes + tileCacheBytes);
    return true;
  }

  if (!acquireFreshBlitBudget(targetCtx, activeCount, metrics.totalFrames, u[15] ?? 0)) {
    return drawLastTileForTarget(targetCtx, cssWidth, cssHeight);
  }

  const blitter = getSharedWebGPUBlitter();
  if (!blitter || blitter.lost) return false;

  try {
    if (blitter.canvas.width !== fixedDim) blitter.canvas.width = fixedDim;
    if (blitter.canvas.height !== fixedDim) blitter.canvas.height = fixedDim;

    const slot = blitter.ringIndex % blitter.uniformBuffers.length;
    blitter.ringIndex += 1;
    const uniformBuffer = blitter.uniformBuffers[slot]!;
    const bindGroup = blitter.bindGroups[slot]!;

    blitter.device.queue.writeBuffer(uniformBuffer, 0, u);
    const encoder = blitter.device.createCommandEncoder();
    const view = blitter.context.getCurrentTexture().createView();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    pass.setPipeline(blitter.pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setViewport?.(0, 0, rw, rh, 0, 1);
    pass.setScissorRect?.(0, 0, rw, rh);
    pass.draw(3);
    pass.end();
    blitter.device.queue.submit([encoder.finish()]);

    const entry = tryCacheTileFromCanvas(blitter.canvas, cacheKey, rw, rh);
    if (entry) {
      lastTileByTarget.set(targetCtx, entry);
      targetCtx.clearRect(0, 0, cssWidth, cssHeight);
      targetCtx.drawImage(entry.canvas, 0, 0, rw, rh, 0, 0, cssWidth, cssHeight);
    } else {
      targetCtx.clearRect(0, 0, cssWidth, cssHeight);
      targetCtx.drawImage(blitter.canvas, 0, 0, rw, rh, 0, 0, cssWidth, cssHeight);
    }
    renderScheduler.recordGpuMetrics(1, stageVramBytes + tileCacheBytes);
    return true;
  } catch {
    blitter.lost = true;
    if (sharedWebGPUBlitter === blitter) sharedWebGPUBlitter = null;
    return false;
  }
}

const STAGE_UNIFORM_SCRATCH = new Float32Array(SIGIL_UNIFORM_FLOATS);

/**
 * Shared offscreen GPU-to-2D blitter:
 * Renders WebGPU (`tier === "webgpu"`) or WebGL2 (`tier === "webgl2"`) offscreen volumetric stage
 * and blits to `ctx` without spawning per-instance swapchains; invokes `fallback2D()` when
 * `tier` is `"canvas2d"` | `"static"`, `reducedMotion` is true, or GPU offscreen rendering is unavailable.
 */
export function renderCompanionStage(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  dpr: number,
  tier: RenderTier,
  uniforms: CompanionStageUniforms,
  fallback2D: () => void,
): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  if (tier === "canvas2d" || tier === "static" || uniforms.reducedMotion) {
    fallback2D();
    return;
  }

  const metrics = renderScheduler.getMetrics();
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const clampedDpr =
    metrics.activeCount > 12
      ? 1
      : Math.max(1, Math.min(2, safeDpr));
  const backingWidth = Math.max(1, Math.min(MAX_OFFSCREEN_DIM, Math.round(width * clampedDpr)));
  const backingHeight = Math.max(1, Math.min(MAX_OFFSCREEN_DIM, Math.round(height * clampedDpr)));

  const safeMoodIdx = Math.max(0, Math.min(MOOD_LIST.length - 1, Math.round(finiteOr(uniforms.moodIndex, 0))));
  const mood = MOOD_LIST[safeMoodIdx] ?? "idle";
  const gazeX = finiteOr(uniforms.gaze?.current?.x ?? uniforms.gaze?.x, 0);
  const gazeY = finiteOr(uniforms.gaze?.current?.y ?? uniforms.gaze?.y, 0);

  const packed = writeSigilUniforms(STAGE_UNIFORM_SCRATCH, {
    width,
    height,
    timeSec: finiteOr(uniforms.timeSec, 0),
    variant: uniforms.stageVariant,
    hueDeg: finiteOr(uniforms.hueDeg, 0),
    glow: finiteOr(uniforms.energy, 0),
    detail: finiteOr(uniforms.detail, 0),
    mood,
    gazeX,
    gazeY,
    micRms: 0,
    voiceRms: finiteOr(uniforms.voiceLevel, 0),
    darkTheme: uniforms.darkTheme,
    qualityScale: qualityTierToScale(uniforms.quality),
    formIndex: finiteOr(uniforms.formIndex, 0),
    optic: uniforms.optic,
    spectrum: uniforms.spectrum,
  });

  if (tier === "webgpu") {
    if (renderSigilWebGPUTo2D(ctx, packed, width, height, backingWidth, backingHeight)) {
      return;
    }
    if (renderSigilWebGL2To2D(ctx, packed, width, height, backingWidth, backingHeight)) {
      return;
    }
    fallback2D();
    return;
  }

  if (tier === "webgl2") {
    if (renderSigilWebGL2To2D(ctx, packed, width, height, backingWidth, backingHeight)) {
      return;
    }
  }

  fallback2D();
}
