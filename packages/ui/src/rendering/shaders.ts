/**
 * Self-contained 3D raymarched SDF + PBR shaders (WGSL for WebGPU, GLSL ES 3.00 for WebGL2)
 * and perceptual OKLCH color helpers for Ancilla's procedural optical surfaces.
 *
 * Zero external dependencies, zero eval, zero network requests, and < 1 KiB GPU buffer allocation.
 */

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
  qualityScale?: number; // 0.5..1.0
}

export const SIGIL_UNIFORM_FLOATS = 16; // 64 bytes (std140 / WGSL 16-byte aligned)

const VARIANT_CODE: Record<SdfVariant, number> = {
  halo: 0,
  optic: 1,
  cipher: 2,
  stage: 3,
};

const MOOD_CODE: Record<SdfMood, number> = {
  idle: 0,
  working: 1,
  attention: 2,
  delight: 3,
  concern: 4,
  asleep: 5,
};

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function linearToSrgb(c: number): number {
  const v = clamp01(c);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/**
 * Converts perceptual OKLCH `(L in 0..1, C in 0..0.4, H in degrees)` to clamped sRGB `[r, g, b]` in `0..1`.
 */
export function oklchToRgb(l: number, c: number, hDeg: number): [number, number, number] {
  const hRad = (hDeg * Math.PI) / 180;
  const a = c * Math.cos(hRad);
  const b = c * Math.sin(hRad);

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
 * Packs uniform parameters into a 16-float (`64`-byte) buffer shared by WebGL2 UBO/uniforms and WebGPU.
 * Layout:
 * [0..3]: width, height, timeSec, variantCode
 * [4..7]: rPrimary, gPrimary, bPrimary, glow
 * [8..11]: rSecondary, gSecondary, bSecondary, detail
 * [12..15]: moodCode, gazeX, gazeY, audioEnergy (packed mic+voice or combined)
 */
export function writeSigilUniforms(out: Float32Array, state: SigilUniformState): Float32Array {
  const glow = clamp01(state.glow);
  const [pr, pg, pb] = oklchToRgb(state.darkTheme ? 0.78 + glow * 0.08 : 0.56 + glow * 0.08, 0.15 + glow * 0.05, state.hueDeg);
  const [sr, sg, sb] = oklchToRgb(state.darkTheme ? 0.64 : 0.48, 0.13, (state.hueDeg + 26) % 360);

  out[0] = Math.max(1, state.width);
  out[1] = Math.max(1, state.height);
  out[2] = state.timeSec;
  out[3] = VARIANT_CODE[state.variant] ?? 0;

  out[4] = pr;
  out[5] = pg;
  out[6] = pb;
  out[7] = glow;

  out[8] = sr;
  out[9] = sg;
  out[10] = sb;
  out[11] = Math.max(0, Math.min(3, state.detail));

  out[12] = MOOD_CODE[state.mood] ?? 0;
  out[13] = Math.max(-1, Math.min(1, state.gazeX));
  out[14] = Math.max(-1, Math.min(1, state.gazeY));
  out[15] = clamp01(Math.max(state.voiceRms, state.micRms * 0.85));
  return out;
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

vec2 mapScene(vec3 p, float variant, float t, float detail, float mood, vec2 gaze, float audio) {
  float speed = (mood > 0.5 && mood < 1.5) ? 1.85 : (mood > 4.5 ? 0.25 : 0.72);
  float tt = t * speed;
  float breath = 1.0 + 0.025 * sin(t * 2.2) + audio * 0.12;

  // Apply gentle gaze parallax tilt
  p.xz *= rot(gaze.x * 0.28);
  p.yz *= rot(-gaze.y * 0.24);

  if (variant < 0.5) {
    // Halo: nested 3D precision gimbal rings + luminous core
    vec3 p1 = p;
    p1.xy *= rot(tt * 0.45);
    p1.yz *= rot(0.75 + sin(tt * 0.35) * 0.18);
    float d = sdTorus(p1, vec2(0.86, 0.026));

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
    float irisCollar = sdTorus(q - vec3(0.0, 0.08, 0.0), vec2(0.36, 0.016));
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
    float ring = sdTorus(r1, vec2(0.86, 0.020));
    float matId = crystal < ring ? 1.0 : 0.0;
    return vec2(min(crystal, ring), matId);
  } else {
    // Volumetric pedestal disc stage for 2.5D companion cutouts
    vec3 q = p - vec3(0.0, -0.52, 0.0);
    float pad = sdTorus(q, vec2(0.76, 0.028));
    float disc = length(vec2(max(0.0, length(q.xz) - 0.72), q.y)) - 0.018;
    float haloRing = sdTorus(q - vec3(0.0, 0.04, 0.0), vec2(0.88 + audio * 0.08, 0.014));
    float d = min(min(pad, disc), haloRing);
    float matId = haloRing < disc ? 1.0 : 0.0;
    return vec2(d, matId);
  }
}

vec3 calcNormal(vec3 p, float variant, float t, float detail, float mood, vec2 gaze, float audio) {
  vec2 e = vec2(0.0025, -0.0025);
  vec3 nRaw =
    e.xyy * mapScene(p + e.xyy, variant, t, detail, mood, gaze, audio).x +
    e.yyx * mapScene(p + e.yyx, variant, t, detail, mood, gaze, audio).x +
    e.yxy * mapScene(p + e.yxy, variant, t, detail, mood, gaze, audio).x +
    e.xxx * mapScene(p + e.xxx, variant, t, detail, mood, gaze, audio).x;
  float nLen = length(nRaw);
  return nLen > 1e-5 ? (nRaw / nLen) : vec3(0.0, 0.0, 1.0);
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

  vec3 ro = vec3(0.0, 0.08, 2.75);
  vec3 rd = normalize(vec3(uv, -2.05));

  float dist = 0.0;
  float minD = 10.0;
  float matId = 0.0;
  bool hit = false;

  for (int i = 0; i < 42; i++) {
    vec3 p = ro + rd * dist;
    vec2 res = mapScene(p, variant, t, detail, mood, gaze, audio);
    minD = min(minD, res.x);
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

  if (hit) {
    vec3 p = ro + rd * dist;
    vec3 n = calcNormal(p, variant, t, detail, mood, gaze, audio);
    vec3 v = -rd;
    vec3 l = normalize(vec3(-0.58, 0.72, 0.62)); // Upper-left 135 deg key light
    vec3 h = normalize(l + v);

    float ndotl = clamp(dot(n, l), 0.0, 1.0);
    float ndotv = clamp(dot(n, v), 0.0, 1.0);
    float ndoth = clamp(dot(n, h), 0.0, 1.0);

    float fresnel = 0.04 + 0.96 * pow(max(0.0, 1.0 - ndotv), 4.5);
    float spec = pow(ndoth, 72.0) * 1.05;

    vec3 baseCol = mix(secondary * 0.24, primary * 0.76, matId);
    vec3 lit = baseCol * (0.30 + 0.85 * ndotl);
    lit += mix(primary, vec3(1.0), 0.62) * fresnel * (0.78 + glow * 0.55);
    lit += vec3(1.0) * spec * 0.9;
    if (matId > 0.5) {
      lit += primary * (0.48 + glow * 0.48 + audio * 0.5);
    }

    col = mix(col, lit, 0.98);
    alpha = max(alpha, 0.98);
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

fn mapScene(pIn: vec3<f32>) -> vec2<f32> {
  let t = u.geom.z;
  let variant = u.geom.w;
  let detail = u.colB.w;
  let mood = u.state.x;
  let gaze = u.state.yz;
  let audio = u.state.w;

  let speed = select(select(0.72, 1.85, mood > 0.5 && mood < 1.5), 0.25, mood > 4.5);
  let tt = t * speed;
  let breath = 1.0 + 0.025 * sin(t * 2.2) + audio * 0.12;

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
    var d = sdTorus(p1, vec2<f32>(0.86, 0.026));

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
    let irisCollar = sdTorus(q - vec3<f32>(0.0, 0.08, 0.0), vec2<f32>(0.36, 0.016));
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
    let ring = sdTorus(r1, vec2<f32>(0.86, 0.020));
    let matId = select(0.0, 1.0, crystal < ring);
    return vec2<f32>(min(crystal, ring), matId);
  } else {
    let q = p - vec3<f32>(0.0, -0.52, 0.0);
    let pad = sdTorus(q, vec2<f32>(0.76, 0.028));
    let haloRing = sdTorus(q - vec3<f32>(0.0, 0.04, 0.0), vec2<f32>(0.88 + audio * 0.08, 0.014));
    let matId = select(0.0, 1.0, haloRing < pad);
    return vec2<f32>(min(pad, haloRing), matId);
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

  let ro = vec3<f32>(0.0, 0.08, 2.75);
  let rd = normalize(vec3<f32>(uv, -2.05));

  var dist: f32 = 0.0;
  var minD: f32 = 10.0;
  var matId: f32 = 0.0;
  var hit: bool = false;

  for (var i: i32 = 0; i < 42; i = i + 1) {
    let p = ro + rd * dist;
    let res = mapScene(p);
    minD = min(minD, res.x);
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

  if (hit) {
    let p = ro + rd * dist;
    let n = calcNormal(p);
    let v = -rd;
    let l = normalize(vec3<f32>(-0.58, 0.72, 0.62));
    let h = normalize(l + v);
    let ndotl = clamp(dot(n, l), 0.0, 1.0);
    let ndotv = clamp(dot(n, v), 0.0, 1.0);
    let ndoth = clamp(dot(n, h), 0.0, 1.0);
    let fresnel = 0.04 + 0.96 * pow(max(0.0, 1.0 - ndotv), 4.5);
    let spec = pow(ndoth, 72.0) * 1.05;

    let baseCol = mix(secondary * 0.24, primary * 0.76, matId);
    var lit = baseCol * (0.30 + 0.85 * ndotl);
    lit = lit + mix(primary, vec3<f32>(1.0), 0.62) * fresnel * (0.78 + glow * 0.55);
    lit = lit + vec3<f32>(1.0) * spec * 0.9;
    if (matId > 0.5) {
      lit = lit + primary * (0.48 + glow * 0.48 + audio * 0.5);
    }
    col = mix(col, lit, 0.98);
    alpha = max(alpha, 0.98);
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
  };
}

export function drawSigilWebGL2(
  gl: WebGL2RenderingContext,
  compiled: CompiledWebGL2Program,
  uniforms: Float32Array,
  backingWidth: number,
  backingHeight: number,
): void {
  gl.viewport(0, 0, backingWidth, backingHeight);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(compiled.program);
  if (compiled.uGeom) gl.uniform4f(compiled.uGeom, uniforms[0] ?? 1, uniforms[1] ?? 1, uniforms[2] ?? 0, uniforms[3] ?? 0);
  if (compiled.uColA) gl.uniform4f(compiled.uColA, uniforms[4] ?? 0.3, uniforms[5] ?? 0.9, uniforms[6] ?? 0.7, uniforms[7] ?? 0.7);
  if (compiled.uColB) gl.uniform4f(compiled.uColB, uniforms[8] ?? 0.2, uniforms[9] ?? 0.7, uniforms[10] ?? 0.9, uniforms[11] ?? 1);
  if (compiled.uState) gl.uniform4f(compiled.uState, uniforms[12] ?? 0, uniforms[13] ?? 0, uniforms[14] ?? 0, uniforms[15] ?? 0);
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
    canvas.width = 256;
    canvas.height = 256;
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
  const blitter = getOrCreateOffscreenBlitter();
  if (!blitter || blitter.lost || blitter.gl.isContextLost()) return false;
  try {
    const rw = Math.max(1, Math.min(512, Math.round(backingWidth)));
    const rh = Math.max(1, Math.min(512, Math.round(backingHeight)));
    if (blitter.canvas.width !== rw) blitter.canvas.width = rw;
    if (blitter.canvas.height !== rh) blitter.canvas.height = rh;
    if (blitter.vao) blitter.gl.bindVertexArray(blitter.vao);
    drawSigilWebGL2(blitter.gl, blitter.program, uniforms, rw, rh);
    targetCtx.clearRect(0, 0, cssWidth, cssHeight);
    targetCtx.drawImage(blitter.canvas, 0, 0, rw, rh, 0, 0, cssWidth, cssHeight);
    return true;
  } catch {
    blitter.lost = true;
    sharedWebGL2Blitter = null;
    return false;
  }
}
