/**
 * Studio companions as solid objects. Each one is its own art over a height field: the view ray is marched into the field,
 * so a companion that turns shows its sides and covers what is behind it; its surface is lit again by the key light every
 * other surface in Ancilla stands in, by the colour its owner chose and by its own eye, and what lies under it reflects it.
 *
 * At rest the picture is the art itself: relighting is a ratio against the light the art was made in, so nothing about a
 * companion's design changes until it moves. The pose comes from `presence.ts`; nothing here decides what it does.
 */

import { GLSL_COMMON, GLSL_HEAD } from "./glsl.js";
import { photonStage, type PhotonStage } from "./stage.js";

export type CompanionEyeKind = "lens" | "lid" | "visor" | "core" | "trace";

export interface CompanionPose {
  /** Radians; positive turns to its left, our right. */
  readonly yaw: number;
  readonly pitch: number;
  readonly roll: number;
  /** Up and down, in units of the 160 box; positive is down. */
  readonly heave: number;
  /** 1 at rest; larger leans towards you. */
  readonly lean: number;
  readonly gazeX: number;
  readonly gazeY: number;
  /** How open its eye is, 0..1. */
  readonly open: number;
  /** Strength of its own light; 1 at rest. */
  readonly light: number;
  /** How busy it is, 0..1: what flickers in a core. */
  readonly activity: number;
}

export interface CompanionFrame {
  readonly id: string;
  readonly art: string;
  readonly relief: string;
  readonly eyes: readonly (readonly [x: number, y: number, r: number, wide: number])[];
  readonly kind: CompanionEyeKind;
  readonly slide: number;
  readonly foot: readonly [number, number, number];
  readonly light: readonly [number, number, number];
  readonly backing: number;
  /** On a disc of its own (chips, tiles) rather than standing on the slab. */
  readonly disc: boolean;
  readonly dark: boolean;
  /** The hue its owner chose, linear, and how strongly it glows, 0..1. */
  readonly tint: readonly [number, number, number];
  readonly glow: number;
  readonly pose: CompanionPose;
  readonly timeSec: number;
  /** Steps of the march: 24 at most. */
  readonly steps: number;
  /** Points looked through in each pixel: 1, 2 or 4. */
  readonly samples: number;
  /** Its own voice, 0..1; yours, 0..1; eight bands of whichever is sounding. */
  readonly voice: number;
  readonly mic: number;
  readonly bands: ArrayLike<number>;
}

const KIND: Record<CompanionEyeKind, number> = { lens: 0, lid: 1, visor: 2, core: 3, trace: 4 };
const TILE = 192;
const ART = 256;
/** Texture bytes of one companion with its mipmaps. */
const BYTES = Math.round((ART * ART + TILE * TILE) * 4 * 1.334);
const KEEP = 14;

const FS = `${GLSL_HEAD}${GLSL_COMMON}
in vec2 vUv;
out vec4 o;
uniform sampler2D uArt;
uniform sampler2D uRelief;
uniform vec4 uView;    // backing px, dark, on a disc, march steps
uniform vec4 uPose;    // yaw, pitch, roll, heave
uniform vec4 uLook;    // gaze x, gaze y, open, lean
uniform vec4 uLight;   // own light, glow, activity, time
uniform vec3 uTint;
uniform vec3 uOwn;
uniform vec4 uEyes[2]; // centre, radius, how wide it is seen for its height (0: no such eye)
uniform vec4 uRig;     // kind, slide, foot centre x, foot width
uniform vec4 uBox;     // art box: x, y, size; ground y
uniform vec4 uVoice;   // voice, mic, samples per pixel, 0
uniform float uBands[8];

const float DEPTH = 0.62;
const float PIVOT = 0.34;
const vec3 KEY = vec3(-0.485, -0.655, 0.58);

vec3 toLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec2 toUv(vec2 q) { return q * 0.5 + 0.5; }

/** The art where it is opaque, with its cut-out edge as coverage. */
vec4 art(vec2 uv, float lod) {
  if (uv.x <= 0.0 || uv.y <= 0.0 || uv.x >= 1.0 || uv.y >= 1.0) return vec4(0.0);
  return textureLod(uArt, uv, lod);
}

/** Shown larger than it was drawn, the art gets its edges back from its own neighbours, never past their range. */
vec4 artSharp(vec2 uv, float lod, float amount) {
  vec4 c = art(uv, lod);
  if (amount <= 0.0) return c;
  vec2 d = vec2(1.0 / ${ART}.0, 0.0);
  vec4 a = art(uv + d.xy, lod);
  vec4 b = art(uv - d.xy, lod);
  vec4 e = art(uv + d.yx, lod);
  vec4 f = art(uv - d.yx, lod);
  vec4 lo = min(c, min(min(a, b), min(e, f)));
  vec4 hi = max(c, max(max(a, b), max(e, f)));
  return clamp(c + (c - (a + b + e + f) * 0.25) * amount, lo, hi);
}

float seedOf(float i) { return 17.3 + i * 41.7; }
float wrapDiffuse(float x) { return sat(x * 0.82 + 0.18); }

float ggx(float nh, float rough) {
  float a = rough * rough;
  float d = nh * nh * (a * a - 1.0) + 1.0;
  return a * a / (PI * d * d);
}

/** The room it stands in: a soft box high on the left, a strip in its owner's colour on the right, a dark floor. */
vec3 room(vec3 r) {
  float box = smoothstep(0.52, 0.86, dot(r, normalize(vec3(-0.62, -0.62, 0.48))));
  float strip = smoothstep(0.80, 0.95, dot(normalize(vec3(r.x, r.y * 0.28, r.z)), normalize(vec3(0.93, -0.05, 0.36))));
  float sky = smoothstep(0.35, -0.9, r.y);
  return vec3(1.0, 0.985, 0.96) * box * 1.5 + uTint * strip * (0.35 + 0.9 * uLight.y) + vec3(0.62, 0.72, 0.72) * sky * 0.16;
}

// What every part of the picture agrees on; set once in main.
float gUnit;
bool gDisc;
float gTime;
float gHalf;
vec2 gCentre;
vec2 gSlope;
float gKind;
float gOpen;
float gLit;
float gLoud;

/** The body at one point of the picture: linear colour times coverage, and coverage. */
vec4 bodyAt(vec2 p);

void main() {
  vec2 p = vec2(vUv.x, 1.0 - vUv.y) * 160.0;
  float dark = uView.y;
  float own = uLight.x;
  gUnit = 160.0 / uView.x;
  gDisc = uView.z > 0.5;
  gTime = uLight.w;
  gHalf = uBox.z * 0.5;
  gCentre = uBox.xy + gHalf;
  gSlope = tan(uPose.xy) * DEPTH;
  gKind = uRig.x;
  gOpen = uLook.z;
  gLit = own * (gKind < 1.5 ? 1.0 : mix(0.1, 1.0, gOpen));
  gLoud = max(uVoice.x, uVoice.y);
  float unit = gUnit;
  bool disc = gDisc;
  float t = gTime;
  float half_ = gHalf;
  vec2 centre = gCentre;
  vec2 slope = gSlope;
  float kind = gKind;
  float lit = gLit;
  float loud = gLoud;

  vec4 acc = vec4(0.0);

  // The air behind it takes the colour its owner chose.
  {
    float r = length((p - vec2(80.0, 78.0)) * vec2(1.0, 1.04));
    float window = 1.0 - smoothstep(30.0, 79.0, r);
    float k = (exp(-r * r / 1500.0) * 0.05 + exp(-r * r / 520.0) * 0.05) * window * window * (0.2 + 1.0 * uLight.y) * (0.8 + 0.7 * loud) * mix(0.3, 1.0, sat(own));
    acc = resolveLight(uTint * k * (dark > 0.5 ? 1.0 : 0.8), k * 0.55, dark, gl_FragCoord.xy);
  }

  // The ground: a slab of polished dark glass (or porcelain, in the light theme).
  if (!disc) {
    vec2 f = vec2((p.x - 80.0) / 47.0, (p.y - uBox.w) / 8.4);
    float rho = length(f);
    float aa = unit * 1.1 * length(vec2(f.x / 47.0, f.y / 8.4)) / max(rho, 1e-3);
    vec2 g = vec2(f.x, (p.y - uBox.w - 1.9) / 8.4);
    float side = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, length(g));
    float top = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, rho);
    float under = exp(-pow(length(vec2((p.x - 82.0) / 47.0, (p.y - uBox.w - 6.0) / 8.0)), 4.0) * 1.2);
    acc = acc * (1.0 - under * (dark > 0.5 ? 0.5 : 0.13));
    acc.a += under * (dark > 0.5 ? 0.5 : 0.13) * (1.0 - acc.a);
    if (max(side, top) > 0.0) {
      float facing = 0.5 - 0.5 * f.x;
      vec3 wall = dark > 0.5 ? mix(vec3(0.008, 0.013, 0.013), vec3(0.075, 0.1, 0.095), facing * facing) : mix(vec3(0.52, 0.57, 0.56), vec3(0.8, 0.83, 0.82), facing);
      wall += uTint * uLight.y * 0.06;
      vec3 c = wall;
      if (top > 0.0) {
        // Sound crosses the slab as rings: outward when it speaks, inward when it listens.
        float grad = 0.0;
        float sum = 0.0;
        if (loud > 0.004) {
          float dir = uVoice.x >= uVoice.y ? 1.0 : -1.0;
          for (int i = 0; i < 8; i++) {
            float k = 13.0 + 5.4 * float(i);
            float w = 6.4 + 2.7 * float(i);
            float phase = k * rho - dir * w * t;
            float amp = uBands[i] / (1.0 + 0.35 * float(i));
            grad += amp * cos(phase);
            sum += amp;
          }
          grad = grad / max(sum, 0.35) * smoothstep(0.02, 0.25, rho) * (1.0 - smoothstep(0.78, 1.0, rho)) * min(loud * 1.8, 1.0);
        }
        vec3 plate = dark > 0.5 ? mix(vec3(0.0035, 0.0065, 0.0065), vec3(0.02, 0.03, 0.028), pow(sat(0.55 - 0.5 * f.x - 0.42 * f.y), 1.6)) : mix(vec3(0.74, 0.78, 0.77), vec3(0.93, 0.945, 0.94), sat(0.65 - 0.3 * f.x - 0.35 * f.y));
        // Its reflection, softer the farther it falls.
        float drop = max(p.y - (uBox.w - 1.0), 0.0);
        vec2 m = vec2(p.x + grad * 1.6, uBox.w - 2.6 - drop * 1.9 + grad * 1.4 + uPose.w * 2.0);
        vec2 mq = (m - centre) / half_;
        vec4 mirror = vec4(0.0);
        float lod = 0.9 + 0.3 * drop;
        for (int i = -2; i <= 2; i++) mirror += art(toUv(mq + vec2(float(i) * (0.004 + 0.0032 * drop), 0.0)), lod) * (i == 0 ? 0.3 : abs(i) == 1 ? 0.22 : 0.13);
        // Glass sends back more of what it is seen across than of what it is seen into.
        float grazing = 0.3 + 0.35 * sat(0.4 - 0.6 * f.y);
        plate = mix(plate, toLinear(mirror.rgb / max(mirror.a, 1e-3)) * (dark > 0.5 ? 0.6 : 0.85), min(mirror.a * (dark > 0.5 ? 1.5 : 0.55) * grazing, 0.85) * exp(-drop * 0.12));
        // Contact: no light gets in under it, less so the higher it floats.
        vec2 q = vec2((p.x - (uBox.x + uRig.z * uBox.z)) / (uRig.w * uBox.z * 0.62 + 7.0), (p.y - uBox.w + 0.4) / 3.5);
        plate *= 1.0 - (dark > 0.5 ? 0.6 : 0.42) * exp(-dot(q, q) * 1.3) * (1.0 - 0.09 * clamp(-uPose.w, 0.0, 6.0));
        // Pools of light: its owner's colour all over, its own under the eye.
        plate += uTint * uLight.y * (0.014 + 0.05 * loud) * exp(-rho * rho * 1.7);
        plate += uOwn * lit * 0.022 * exp(-dot(vec2(f.x - (uEyes[0].x - 80.0) / 47.0, f.y), vec2(f.x - (uEyes[0].x - 80.0) / 47.0, f.y)) * 3.2);
        plate += mix(uTint, uOwn, 0.35) * max(grad, 0.0) * (dark > 0.5 ? 0.42 : 0.12);
        // The rim catches the key light, then goes round out of it.
        float edge = exp(-pow((1.0 - rho) / max(aa * 1.15, 0.018), 2.0));
        plate += vec3(0.86, 0.95, 0.92) * edge * (dark > 0.5 ? 0.24 : 0.12) * (0.24 + 0.76 * sat(0.55 - 0.75 * f.x - 0.28 * f.y));
        c = mix(c, plate, top);
      }
      float cov = max(side, top);
      acc = vec4(encodeSrgb(c) * cov, cov) + acc * (1.0 - cov);
    }
  }

  // The body, seen through several points of each pixel: a turning silhouette has edges the art never drew.
  {
    int samples = uVoice.z > 3.5 ? 4 : uVoice.z > 1.5 ? 2 : 1;
    vec4 sum = vec4(0.0);
    if (samples == 1) sum = bodyAt(p);
    else if (samples == 2) sum = (bodyAt(p + vec2(0.25, -0.25) * unit) + bodyAt(p - vec2(0.25, -0.25) * unit)) * 0.5;
    else sum = (bodyAt(p + vec2(-0.125, -0.375) * unit) + bodyAt(p + vec2(0.375, -0.125) * unit) + bodyAt(p + vec2(0.125, 0.375) * unit) + bodyAt(p + vec2(-0.375, 0.125) * unit)) * 0.25;
    if (sum.a > 0.003) {
      float noise = (ign(gl_FragCoord.xy) - 0.5) / 255.0;
      acc = vec4((encodeSrgb(sum.rgb / sum.a) + noise) * sum.a, sum.a) + acc * (1.0 - sum.a);
    }
  }

  // Glare: what its eye does to the air in front of it.
  float k = 0.0;
  for (int i = 0; i < 2; i++) {
    vec4 eye = uEyes[i];
    if (eye.w <= 0.0) continue;
    vec2 e = eye.xy;
    vec2 w = (e - centre) / half_ * uLook.w;
    w = rot(-uPose.z) * w * vec2(cos(uPose.x), cos(uPose.y)) + slope * 0.3 + (kind < 2.5 ? uLook.xy * uRig.y * eye.z / half_ : vec2(0.0));
    float d = length(p - centre - vec2(0.0, uPose.w) - w * half_) / eye.z;
    k += (exp(-d * d * 2.6) * 0.085 + exp(-d * 1.3) * 0.02 * (1.0 - smoothstep(2.2, 5.0, d)));
  }
  k *= lit * lit * (0.7 + 1.3 * loud) * (dark > 0.5 ? 1.0 : 0.32);
  if (disc) k *= 1.0 - smoothstep(70.0, 76.0, length(p - 80.0));
  vec4 glare = resolveLight(uOwn * k, k, 1.0, gl_FragCoord.xy);
  acc = glare + acc * (1.0 - glare.a * 0.6);
  o = vec4(min(acc.rgb, vec3(1.0)), sat(acc.a));
}

vec4 bodyAt(vec2 p) {
  float unit = gUnit;
  bool disc = gDisc;
  float t = gTime;
  float half_ = gHalf;
  vec2 centre = gCentre;
  vec2 slope = gSlope;
  float kind = gKind;
  float open = gOpen;
  float lit = gLit;
  float loud = gLoud;
  vec2 q = (p - centre - vec2(0.0, uPose.w)) / half_;
  q = rot(uPose.z) * q / (uLook.w * vec2(cos(uPose.x), cos(uPose.y)));
  if (abs(q.x) >= 1.1 || abs(q.y) >= 1.1) return vec4(0.0);
    int steps = int(uView.w);
    float dz = 1.0 / float(steps);
    float z = 1.0;
    vec2 uv = toUv(q - slope * (1.0 - PIVOT));
    vec2 by = slope * dz * 0.5;
    float h = textureLod(uRelief, uv, 0.0).x;
    float pz = z;
    float ph = h;
    if (dot(slope, slope) > 1e-6) {
      for (int i = 0; i < 24; i++) {
        if (i >= steps || h >= z) break;
        pz = z;
        ph = h;
        z -= dz;
        uv += by;
        h = textureLod(uRelief, uv, 0.0).x;
      }
      float before = pz - ph;
      float after = h - z;
      float k = clamp(before / max(before + after, 1e-4), 0.0, 1.0);
      if (h >= z && pz > z) {
        uv -= by * (1.0 - k);
        z = mix(pz, z, k);
      }
    } else {
      uv = toUv(q);
      z = h;
    }

    float scale = uView.x * uBox.z / 160.0 / ${ART}.0;
    float lod = max(0.0, -log2(scale));
    float sharp = 0.75 * smoothstep(0.85, 1.5, scale);
    float lodR = max(0.0, log2(${TILE}.0 / (uView.x * uBox.z / 160.0)));
    vec2 at = uBox.xy + uv * uBox.z;

    // Its eye. What is behind the glass moves with the gaze, and with the head, more than the glass does.
    vec2 seen = uv;
    float glass = 0.0;
    vec2 dome = vec2(0.0);
    float lid = 0.0;
    vec3 lidColor = vec3(0.0);
    float near = 1e3;
    for (int i = 0; i < 2; i++) {
      vec4 eye = uEyes[i];
      if (eye.w <= 0.0) continue;
      vec2 e = (at - eye.xy) / (eye.z * vec2(eye.w, 1.0));
      float rho = length(e);
      near = min(near, rho * eye.z);
      if (kind < 1.5) {
        if (rho < 1.0) {
          float bulge = 1.0 - rho * rho;
          seen = uv - (uLook.xy * uRig.y * bulge - slope * 0.5 * bulge) * eye.z / uBox.z;
          glass = smoothstep(1.0, 0.86, rho);
          dome = e;
          if (kind < 0.5) {
            // An iris of blades: it closes to a point and opens again.
            float edge = mix(0.0, 1.12, open);
            lid = smoothstep(edge - 0.035, edge + 0.045, rho) * step(open, 0.985);
            float turn = atan(e.y, e.x) / TAU * 9.0 + (1.0 - open) * 1.6 + rho * 0.55;
            float seam = abs(fract(turn) - 0.5);
            lidColor = mix(vec3(0.004), vec3(0.026, 0.028, 0.029), smoothstep(0.02, 0.42, seam)) * (1.2 - 0.5 * rho) + 0.05 * smoothstep(0.455, 0.5, seam);
          } else {
            float upper = mix(0.12, -1.08, open);
            float lower = mix(0.12, 1.08, open);
            float inside = smoothstep(upper - 0.07, upper + 0.07, e.y) * (1.0 - smoothstep(lower - 0.07, lower + 0.07, e.y));
            lid = (1.0 - inside) * step(open, 0.985);
            float seamLine = exp(-pow((e.y - upper) / 0.09, 2.0)) + exp(-pow((e.y - lower) / 0.09, 2.0));
            lidColor = vec3(0.56, 0.54, 0.5) * (0.62 - 0.34 * e.y - 0.2 * rho) * (1.0 - 0.75 * min(seamLine, 1.0));
          }
        }
      } else if (kind < 2.5) {
        float w = 1.0 - smoothstep(1.2, 2.5, length(e * vec2(0.62, 1.15)));
        seen -= vec2(uLook.x, uLook.y * 0.35) * uRig.y * w * eye.z / uBox.z;
      } else if (kind < 3.5) {
        float w = 1.0 - smoothstep(0.55, 1.08, rho);
        float amp = (0.012 + 0.045 * uLight.z + 0.1 * loud) * w;
        vec2 n = vec2(noise2(e * 2.6 + vec2(t * 0.53, seedOf(float(i)))), noise2(e * 2.6 + vec2(seedOf(float(i) + 3.0), -t * 0.47))) - 0.5;
        seen -= (uLook.xy * uRig.y * w + n * amp * 3.0) * eye.z / uBox.z;
      } else {
        // The beam on the screen bends to the bands of the voice; in silence it is a circle.
        float w = 1.0 - smoothstep(1.0, 1.35, rho);
        float a = atan(e.y, e.x);
        float bend = 0.0;
        for (int k = 0; k < 8; k++) bend += uBands[k] * sin(float(k + 2) * a + t * (2.1 + 0.9 * float(k)) * (mod(float(k), 2.0) < 0.5 ? 1.0 : -1.0)) / (1.0 + 0.55 * float(k));
        bend = 0.17 * tanh(bend * min(loud * 2.4, 1.0) * 0.9) + 0.012 * uLight.z * sin(3.0 * a - t * 1.7);
        seen = uv - (e * bend * w + uLook.xy * uRig.y * w) * eye.z / uBox.z;
      }
    }

    vec4 a = artSharp(seen, lod, sharp);
    float cov = art(uv, lod).a;
    if (cov <= 0.003) return vec4(0.0);
      vec3 base = toLinear(a.rgb / max(a.a, 1e-3));
      vec4 r = textureLod(uRelief, uv, lodR);
      float glowing = textureLod(uRelief, seen, lodR).w;
      vec3 n0 = vec3(r.yz * 2.0 - 1.0, 0.0);
      n0.z = sqrt(max(0.02, 1.0 - dot(n0.xy, n0.xy)));
      n0 = normalize(n0);
      // Turn the surface with the head, then see it in a light that did not turn.
      vec3 n = n0;
      float cy = cos(uPose.x);
      float sy = sin(uPose.x);
      n = vec3(n.x * cy + n.z * sy, n.y, n.z * cy - n.x * sy);
      float cp = cos(uPose.y);
      float sp = sin(uPose.y);
      n = vec3(n.x, n.y * cp + n.z * sp, n.z * cp - n.y * sp);
      n.xy = rot(-uPose.z) * n.xy;

      // How much of the key light reaches it: a short walk through the same field towards the light.
      float shade = 0.0;
      vec2 toward = KEY.xy / KEY.z * DEPTH * 0.5;
      for (int i = 1; i <= 6; i++) {
        float s = float(i) * 0.045;
        float over = textureLod(uRelief, uv + toward * s, lodR).x - (z + s) - 0.012;
        shade = max(shade, over * (1.0 - float(i) / 7.0) * 9.0);
      }
      float open_ = 1.0 - 0.3 * sat(shade);

      float was = wrapDiffuse(dot(n0, KEY));
      float now = wrapDiffuse(dot(n, KEY));
      float relit = (0.34 + now * open_) / (0.34 + was);
      vec3 c = base * mix(1.0, relit, 0.92);

      float lum = dot(base, vec3(0.2126, 0.7152, 0.0722));
      float chroma = max(base.r, max(base.g, base.b)) - min(base.r, min(base.g, base.b));
      // Black parts are moulded and take only a clear coat; greys and warm tones are metal; pale ones are glazed.
      float metal = smoothstep(0.02, 0.12, lum) * (1.0 - smoothstep(0.3, 0.62, lum)) * 0.65 + sat(chroma * 2.0) * 0.35 * smoothstep(0.02, 0.1, lum);
      float rough = mix(0.33, 0.27, metal);
      vec3 f0 = mix(vec3(0.03), max(base * 1.5, vec3(0.05)), metal);
      vec3 half_v = normalize(KEY + vec3(0.0, 0.0, 1.0));
      float fres = pow(1.0 - sat(n.z), 5.0);
      vec3 spec = (f0 + (1.0 - f0) * fres) * min(ggx(sat(dot(n, half_v)), rough), 7.0) * 0.17 * open_;
      vec3 mirror = room(reflect(vec3(0.0, 0.0, -1.0), n));
      c += (spec + mirror * (f0 * 0.3 + (1.0 - f0) * fres * 0.45) * mix(1.0, 0.72, sat(shade))) * (1.0 - 0.62 * sat(lum));

      // The light behind it, in its owner's colour, round the far edge.
      float rim = pow(1.0 - sat(n.z), 2.4) * sat(0.42 + 0.7 * dot(normalize(n.xy + 1e-4), vec2(0.86, 0.12)));
      c += uTint * rim * (0.06 + 0.4 * uLight.y) * (0.75 + 0.8 * uVoice.y);

      // Light from its own eye falls on whatever faces it.
      for (int i = 0; i < 2; i++) {
        vec4 eye = uEyes[i];
        if (eye.w <= 0.0) continue;
        vec3 l = vec3((eye.xy - at) / eye.z, 0.85);
        float d2 = dot(l.xy, l.xy);
        c += (base * 0.85 + 0.0015) * uOwn * lit * sat(dot(n, normalize(l))) * 0.4 / (1.0 + d2 * d2 * 0.55 + d2) * (1.0 - glowing);
      }

      // Its own light. In a core and along a visor it is never quite still while there is work.
      float flicker = 1.0;
      if (uLight.z > 0.01 || loud > 0.01) flicker += (noise2(at * 0.21 + vec2(t * 1.9, -t * 1.3)) - 0.5) * (0.5 * uLight.z + 0.7 * loud);
      vec3 shine = base * lit * flicker * (1.0 + 0.9 * loud);
      c = mix(c, shine + base * max(lit - 1.0, 0.0) * 0.5, glowing);

      if (glass > 0.0) {
        c = mix(c, lidColor * (0.7 + 0.6 * now) + uOwn * 0.03 * open, lid);
        vec3 g = normalize(vec3(dome * 0.78, sqrt(max(0.05, 1.0 - 0.61 * dot(dome, dome)))));
        g = normalize(vec3(g.xy + slope * 0.7, g.z));
        vec3 gr = room(reflect(vec3(0.0, 0.0, -1.0), g));
        float gf = 0.035 + 0.9 * pow(1.0 - sat(g.z), 5.0);
        c += (gr * gf * 1.5 + vec3(1.0) * min(ggx(sat(dot(g, half_v)), 0.17), 30.0) * 0.012) * glass * (1.0 - 0.7 * lid);
      }

      c = min(c, vec3(0.78)) + (1.0 - exp(-max(c - 0.78, 0.0) / 0.22)) * 0.22;
      if (disc) {
        float r2 = length(p - 80.0);
        cov *= 1.0 - smoothstep(76.0 - unit, 76.0 + unit, r2);
        c *= 1.0 - 0.38 * smoothstep(48.0, 77.0, r2 * (0.86 + 0.14 * (p.y - 80.0) / 80.0));
      }
      return vec4(c * cov, cov);
}
`;

const PROGRAM = { key: "companion", fs: FS };

interface Skin {
  art: WebGLTexture;
  relief: WebGLTexture;
  epoch: number;
  used: number;
}

interface Pixels {
  readonly art: ImageBitmap | HTMLImageElement;
  readonly relief: Uint8Array;
}

const skins = new Map<string, Skin>();
const decoded = new Map<string, Pixels>();
const decoding = new Map<string, Promise<boolean>>();
let clock = 0;

async function decodeImage(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.decoding = "async";
  image.src = url;
  await image.decode();
  return image;
}

/** Four grey tiles (depth, normal x, normal y, own light) become the four channels of one texture. */
function packRelief(image: HTMLImageElement): Uint8Array {
  const canvas = document.createElement("canvas");
  canvas.width = TILE * 2;
  canvas.height = TILE * 2;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2D context");
  ctx.drawImage(image, 0, 0, TILE * 2, TILE * 2);
  const src = ctx.getImageData(0, 0, TILE * 2, TILE * 2).data;
  canvas.width = 0;
  const out = new Uint8Array(TILE * TILE * 4);
  const wide = TILE * 2;
  for (let y = 0; y < TILE; y += 1) {
    for (let x = 0; x < TILE; x += 1) {
      const to = (y * TILE + x) * 4;
      out[to] = src[(y * wide + x) * 4] as number;
      out[to + 1] = src[(y * wide + x + TILE) * 4] as number;
      out[to + 2] = src[((y + TILE) * wide + x) * 4] as number;
      out[to + 3] = src[((y + TILE) * wide + x + TILE) * 4] as number;
    }
  }
  return out;
}

/** Reads a companion's art and surface maps; true once it can be drawn. Safe to ask for as often as you like. */
export function prepareCompanion(id: string, art: string, relief: string): Promise<boolean> {
  if (decoded.has(id) || skinReady(id)) return Promise.resolve(true);
  const pending = decoding.get(id);
  if (pending) return pending;
  const work = Promise.all([decodeImage(art), decodeImage(relief)])
    .then(([a, r]) => {
      decoded.set(id, { art: a, relief: packRelief(r) });
      return true;
    })
    .catch(() => false)
    .finally(() => decoding.delete(id));
  decoding.set(id, work);
  return work;
}

function skinReady(id: string): boolean {
  const skin = skins.get(id);
  return Boolean(skin && skin.epoch === photonStage.epoch);
}

/** True when the next `paintCompanion` for it can draw. */
export function companionReady(id: string): boolean {
  return decoded.has(id) || skinReady(id);
}

function texture(gl: WebGL2RenderingContext, upload: () => void): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  upload();
  gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

function skinOf(stage: PhotonStage, id: string): Skin | null {
  const have = skins.get(id);
  if (have && have.epoch === stage.epoch) {
    have.used = ++clock;
    return have;
  }
  if (have) skins.delete(id);
  const pixels = decoded.get(id);
  if (!pixels) return null;
  const gl = stage.gl;
  gl.activeTexture(gl.TEXTURE0);
  const art = texture(gl, () => {
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, pixels.art);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  });
  const relief = texture(gl, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, TILE, TILE, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels.relief));
  if (!art || !relief) return null;
  const skin: Skin = { art, relief, epoch: stage.epoch, used: ++clock };
  skins.set(id, skin);
  stage.account(BYTES);
  decoded.delete(id);
  if (skins.size > KEEP) {
    let oldest: string | null = null;
    for (const [key, s] of skins) if (key !== id && (oldest === null || s.used < (skins.get(oldest) as Skin).used)) oldest = key;
    const gone = oldest === null ? undefined : skins.get(oldest);
    if (oldest !== null && gone) {
      if (gone.epoch === stage.epoch) {
        gl.deleteTexture(gone.art);
        gl.deleteTexture(gone.relief);
        stage.account(-BYTES);
      }
      skins.delete(oldest);
    }
  }
  return skin;
}

const eyeScratch = new Float32Array(8);
const bandScratch = new Float32Array(8);

/** Draws a companion on `target`. False when the GPU cannot take it now, or its maps are still being read. */
export function paintCompanion(target: CanvasRenderingContext2D, frame: CompanionFrame): boolean {
  if (!companionReady(frame.id)) return false;
  const side = Math.round(frame.backing);
  return photonStage.paint(target, side, side, (stage) => {
    const program = stage.program(PROGRAM);
    if (!program) return false;
    const skin = skinOf(stage, frame.id);
    if (!skin) return false;
    const gl = stage.gl;
    stage.bindEmptyVao();
    gl.useProgram(program.handle);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, skin.relief);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, skin.art);
    eyeScratch.fill(0);
    frame.eyes.slice(0, 2).forEach((eye, i) => eyeScratch.set(eye, i * 4));
    for (let i = 0; i < 8; i += 1) bandScratch[i] = frame.bands[i] ?? 0;
    const { pose } = frame;
    const box = frame.disc ? { x: 11, y: 11, size: 138 } : { x: 15, y: 11, size: 130 };
    // On a small disc the camera comes in on the face, so its eye can still be read at 26 px.
    const near = frame.disc ? Math.max(0, Math.min(1, (110 - side) / 60)) : 0;
    if (near > 0) {
      const eye = frame.eyes[0] as readonly number[];
      const u = ((eye[0] as number) - 15) / 130;
      const v = ((eye[1] as number) - 14) / 130;
      box.size = 138 + 40 * near;
      const middle = (c: number) => 80 - (0.5 + (c - 0.5) * 0.62 * near) * box.size;
      box.x = middle(u);
      box.y = middle(v);
    }
    const ground = box.y + frame.foot[1] * box.size + 3.4;
    const k = box.size / 130;
    const shift = { x: box.x - 15 * k, y: box.y - 14 * k, k };
    for (let i = 0; i < 2; i += 1) {
      eyeScratch[i * 4] = (eyeScratch[i * 4] as number) * shift.k + shift.x;
      eyeScratch[i * 4 + 1] = (eyeScratch[i * 4 + 1] as number) * shift.k + shift.y;
      eyeScratch[i * 4 + 2] = Math.max(0.001, (eyeScratch[i * 4 + 2] as number) * shift.k);
    }
    program
      .i1("uArt", 0)
      .i1("uRelief", 1)
      .f4("uView", side, frame.dark ? 1 : 0, frame.disc ? 1 : 0, Math.max(4, Math.min(24, Math.round(frame.steps))))
      .f4("uPose", pose.yaw, pose.pitch, pose.roll, pose.heave)
      .f4("uLook", pose.gazeX, pose.gazeY, pose.open, pose.lean)
      .f4("uLight", pose.light, frame.glow, pose.activity, frame.timeSec % 1800)
      .f3("uTint", frame.tint)
      .f3("uOwn", frame.light)
      .fv4("uEyes", eyeScratch)
      .f4("uRig", KIND[frame.kind], frame.slide, frame.foot[0], frame.foot[2])
      .f4("uBox", box.x, box.y, box.size, ground)
      .f4("uVoice", frame.voice, frame.mic, frame.samples, 0)
      .fv1("uBands", bandScratch);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return true;
  });
}
