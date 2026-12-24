/**
 * The sigils as instruments. The halo is a set of gimbal rings hung round a core that lights them from inside; the optic
 * is a lens you look into, with an iris at one depth and an eye behind it at another; the cipher is two crystal frames
 * turning against each other. Same figures and the same variants as the drawn ones, in one room, under one light.
 */

import { GLSL_COMMON, GLSL_HEAD, GLSL_SDF2 } from "./glsl.js";
import type { CompanionPose } from "./companion.js";
import { photonStage } from "./stage.js";

export type SigilForm = "halo" | "optic" | "cipher";

export interface SigilFrame {
  readonly form: SigilForm;
  /** Which of the four variants: rings, blades or sides. */
  readonly detail: number;
  readonly backing: number;
  /** On a disc of its own rather than in the open. */
  readonly disc: boolean;
  readonly dark: boolean;
  readonly tint: readonly [number, number, number];
  readonly glow: number;
  readonly pose: CompanionPose;
  /** How far its parts have turned, in radians of the slowest one. */
  readonly spin: number;
  readonly timeSec: number;
  readonly steps: number;
  readonly voice: number;
  readonly mic: number;
  readonly bands: ArrayLike<number>;
}

const FORM: Record<SigilForm, number> = { halo: 0, optic: 1, cipher: 2 };

const FS = `${GLSL_HEAD}${GLSL_COMMON}${GLSL_SDF2}
in vec2 vUv;
out vec4 o;
uniform vec4 uView;   // backing px, dark, on a disc, march steps
uniform vec4 uPose;   // yaw, pitch, roll, heave
uniform vec4 uLook;   // gaze x, gaze y, open, lean
uniform vec4 uLight;  // own light, glow, activity, time
uniform vec4 uForm;   // form, detail, spin, loudness
uniform vec3 uTint;
uniform float uBands[8];

const vec3 KEY = vec3(-0.485, 0.655, 0.58);

mat3 rx(float a) { float c = cos(a), s = sin(a); return mat3(1, 0, 0, 0, c, s, 0, -s, c); }
mat3 ry(float a) { float c = cos(a), s = sin(a); return mat3(c, 0, -s, 0, 1, 0, s, 0, c); }
mat3 rz(float a) { float c = cos(a), s = sin(a); return mat3(c, s, 0, -s, c, 0, 0, 0, 1); }

mat3 gFrame;      // the head it all hangs from
mat3 gA, gB, gC, gD;
float gCore;

/** A band: a flat ring with rounded edges, r from the axis, half w thick, half h deep. */
float band(vec3 q, float r, float w, float h) {
  vec2 d = abs(vec2(length(q.xy) - r, q.z)) - vec2(w, h) + 0.012;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - 0.012;
}

float poly(vec2 p, float n, float r) {
  float a = atan(p.x, p.y);
  float s = TAU / n;
  a = abs(mod(a + s * 0.5, s) - s * 0.5);
  return length(p) * cos(a) - r * cos(PI / n);
}

/** Nearest thing and what it is: 1 ring, 2 core, 3 bead, 4 crystal, 5 filament. */
vec2 scene(vec3 p) {
  vec3 q = gFrame * p;
  vec2 hit = vec2(1e3, 0.0);
  float detail = uForm.y;
  if (uForm.x < 0.5) {
    float rings = detail < 0.5 ? 2.0 : detail > 2.5 ? 4.0 : 3.0;
    vec3 a = gA * q;
    float d = band(a, 0.86, 0.017, 0.05);
    // The outer ring is open in four places, unevenly, as it was drawn.
    float an = atan(a.y, a.x);
    float g1 = abs(mod(an + 0.35, PI) - 0.35) - 0.075;
    float g2 = abs(mod(an - 1.28, PI) - 0.35) - 0.05;
    d = max(d, -min(g1, g2) * 0.86);
    if (d < hit.x) hit = vec2(d, 1.0);
    vec3 b = gB * q;
    d = band(b, 0.68, 0.028, 0.036);
    if (d < hit.x) hit = vec2(d, 1.2);
    d = length(b - vec3(0.68, 0.0, 0.0)) - 0.052;
    if (d < hit.x) hit = vec2(d, 3.0);
    if (rings > 2.5) {
      vec3 c = gC * q;
      d = band(c, 0.51, 0.012, 0.045);
      if (d < hit.x) hit = vec2(d, 1.4);
    }
    if (rings > 3.5) {
      vec3 e = gD * q;
      d = band(e, 0.375, 0.016, 0.026);
      if (d < hit.x) hit = vec2(d, 1.6);
    }
    d = length(q) - gCore;
    if (d < hit.x) hit = vec2(d, 2.0);
  } else {
    float n = 3.0 + detail;
    vec3 a = gA * q;
    float f = poly(a.xy, n, 0.84);
    vec2 w = abs(vec2(f + 0.034, a.z)) - vec2(0.034, 0.052);
    float d = max(max(w.x, w.y), (w.x + w.y + 0.022) * 0.7071);
    if (d < hit.x) hit = vec2(d, 4.0);
    float s = TAU / n;
    float an = atan(a.x, a.y);
    float k = (floor(an / s) + 0.5) * s;
    vec3 v = a;
    v.xy = mat2(cos(k), sin(k), -sin(k), cos(k)) * v.xy;
    d = length(v - vec3(0.0, 0.81, 0.0)) - 0.05;
    if (d < hit.x) hit = vec2(d, 3.0);
    d = length(vec3(v.x, v.y - clamp(v.y, 0.1, 0.78), v.z)) - 0.0075;
    if (d < hit.x) hit = vec2(d, 5.0);
    vec3 b = gB * q;
    f = poly(b.xy, n, 0.5);
    w = abs(vec2(f + 0.024, b.z)) - vec2(0.024, 0.036);
    d = max(max(w.x, w.y), (w.x + w.y + 0.016) * 0.7071);
    if (d < hit.x) hit = vec2(d, 4.5);
    vec3 e = abs(gC * q);
    d = (e.x + e.y + e.z - gCore * 1.25) * 0.577;
    if (d < hit.x) hit = vec2(d, 2.0);
  }
  return hit;
}

vec3 normalAt(vec3 p) {
  const vec2 e = vec2(0.0016, -0.0016);
  return normalize(e.xyy * scene(p + e.xyy).x + e.yyx * scene(p + e.yyx).x + e.yxy * scene(p + e.yxy).x + e.xxx * scene(p + e.xxx).x);
}

float ggx(float nh, float rough) {
  float a = rough * rough;
  float d = nh * nh * (a * a - 1.0) + 1.0;
  return a * a / (PI * d * d);
}

vec3 room(vec3 r) {
  float box = smoothstep(0.5, 0.9, dot(r, normalize(vec3(-0.62, 0.62, 0.48))));
  float strip = smoothstep(0.80, 0.96, dot(normalize(vec3(r.x, r.y * 0.28, r.z)), normalize(vec3(0.93, 0.05, 0.36))));
  float sky = smoothstep(-0.35, 0.9, r.y);
  return vec3(1.0, 0.985, 0.96) * box * 1.5 + uTint * strip * (0.4 + 0.9 * uLight.y) + vec3(0.62, 0.72, 0.72) * sky * 0.16;
}

/** Colour of a thin film seen at an angle: the path through it sets which wavelengths come back. */
vec3 film(float c, float thickness) {
  vec3 phase = thickness * c / vec3(0.65, 0.55, 0.45);
  return 0.5 + 0.5 * cos(TAU * phase);
}

vec4 lens(vec2 p, float px);

void main() {
  float unit = 160.0 / uView.x;
  vec2 at = vec2(vUv.x, 1.0 - vUv.y) * 160.0;
  float dark = uView.y;
  bool disc = uView.z > 0.5;
  float own = uLight.x;
  float loud = uForm.w;
  float reach = disc ? 60.0 : 66.0;
  vec2 p = (at - vec2(80.0, 79.0 + uPose.w)) * vec2(1.0, -1.0) / (reach * uLook.w);
  float px = unit / (reach * uLook.w);

  vec4 acc = vec4(0.0);
  {
    float r = length(at - 80.0);
    float window = 1.0 - smoothstep(26.0, 79.0, r);
    float k = (exp(-r * r / 1300.0) * 0.06 + exp(-r * r / 300.0) * 0.07) * window * window * (0.25 + uLight.y) * (0.7 + 0.8 * loud) * mix(0.2, 1.0, sat(own));
    acc = resolveLight(uTint * k, k * 0.6, dark, gl_FragCoord.xy);
  }

  vec4 body = vec4(0.0);
  if (uForm.x > 0.5 && uForm.x < 1.5) {
    body = lens(p, px);
  } else if (dot(p, p) < 1.7) {
    float spin = uForm.z;
    gFrame = rz(uPose.z) * rx(uPose.y * 1.6) * ry(-uPose.x * 1.6);
    if (uForm.x < 0.5) {
      gA = rz(spin) * rx(1.02) * ry(0.34);
      gB = rz(-spin * 1.62) * rx(-0.42) * ry(0.86);
      gC = rz(spin * 0.74) * rx(0.36) * ry(-0.92);
      gD = rz(-spin * 2.27) * rx(-1.05) * ry(-0.28);
      gCore = 0.19 * (1.0 + 0.05 * sin(uLight.w * 1.3) * step(0.01, uLight.x) + 0.16 * loud);
    } else {
      gA = rz(spin * 0.62) * rx(0.36) * ry(0.44);
      gB = rz(-spin * 1.13 + PI / (3.0 + uForm.y)) * rx(-0.5) * ry(-0.34);
      gC = ry(spin * 1.9) * rx(0.4);
      gCore = 0.13 * (1.0 + 0.05 * sin(uLight.w * 1.1) + 0.22 * loud);
    }
    vec3 ro = vec3(p * 0.86, 4.4);
    vec3 rd = normalize(vec3(p * 0.14 * 0.23, -1.0));
    float t = 3.0;
    int steps = int(uView.w);
    int left = steps * (uForm.x < 0.5 ? 1 : 2);
    // Crystal lets some of what is behind it through, so the ray goes on: up to four surfaces, front to back.
    for (int layer = 0; layer < 4; layer++) {
    float closest = 1e3;
    float tc = t;
    bool found = false;
    // Having just come out of something, the ray is close to it; only what it is nearing counts.
    bool nearing = layer == 0;
    float last = 0.0;
    for (int i = 0; i < 128; i++) {
      if (left <= 0) break;
      left--;
      vec2 h = scene(ro + rd * t);
      nearing = nearing || h.x < last;
      last = h.x;
      if (nearing && h.x < closest) {
        closest = h.x;
        tc = t;
      }
      if (nearing && h.x < 0.0008) {
        found = true;
        break;
      }
      t += max(h.x * 0.9, 0.0008);
      if (t > 5.9) break;
    }
    // A near miss is part of the edge: its share of the pixel is how near it came.
    float cov = found ? 1.0 : 1.0 - smoothstep(0.0, px * 1.25, closest);
    if (cov <= 0.003) break;
    float clear = 0.0;
    {
      vec3 pos = ro + rd * tc;
      float what = scene(pos).y;
      vec3 n = normalAt(pos);
      vec3 v = -rd;
      vec3 half_v = normalize(KEY + v);
      vec3 toCore = -pos;
      float d2 = dot(toCore, toCore);
      vec3 lc = normalize(toCore);
      float lamp = own * (0.55 + 0.9 * uLight.y) * (1.0 + 1.6 * loud);
      vec3 c;
      float fres = pow(1.0 - sat(dot(n, v)), 5.0);
      if (what < 1.9) {
        // Rings: dark brushed metal, engraved, lit by the lamp they are hung round and by the room.
        vec3 local = what < 1.1 ? gA * gFrame * pos : what < 1.3 ? gB * gFrame * pos : what < 1.5 ? gC * gFrame * pos : gD * gFrame * pos;
        float an = atan(local.y, local.x);
        float marks = 1.0;
        if (what < 1.3 && uForm.y > 1.5 || what > 1.3) {
          float per = what < 1.1 ? 72.0 : what < 1.3 ? 48.0 : 36.0;
          float cell = abs(fract(an / TAU * per) - 0.5);
          marks = 1.0 - 0.55 * smoothstep(0.40, 0.47, cell) * smoothstep(0.4, 0.9, abs(dot(n, normalize(transpose(gFrame) * (transpose(what < 1.1 ? gA : what < 1.3 ? gB : what < 1.5 ? gC : gD) * vec3(cos(an), sin(an), 0.0))))));
        }
        float grain = 0.94 + 0.06 * noise1(an * 160.0 + what * 40.0);
        vec3 metal = mix(vec3(0.34, 0.4, 0.4), uTint, 0.42) * grain * marks;
        float back = sat(dot(n, lc));
        c = metal * 0.045;
        c += metal * sat(dot(n, KEY)) * 0.34;
        c += (metal * 0.5 + 0.06) * min(ggx(sat(dot(n, half_v)), 0.3), 8.0) * 0.17 * step(0.0, dot(n, KEY));
        c += room(reflect(rd, n)) * mix(metal * 0.55, vec3(1.0), fres) * 0.42;
        c += uTint * (metal * 1.3 + 0.1) * back * lamp * 0.2 / (0.1 + d2) * marks;
        c += mix(uTint, vec3(1.0), 0.3) * pow(back, 24.0) * lamp * 0.12 * marks / (0.3 + d2);
      } else if (what < 2.5) {
        // The core: a small sun. Darker at its limb, moving inside only while there is something to move it.
        float mu = sat(dot(n, v));
        float cell = noise2(pos.xy * 13.0 + uLight.w * vec2(0.21, -0.16) * (0.3 + uLight.z)) * noise2(pos.yx * 7.0 - uLight.w * 0.12);
        vec3 hot = mix(uTint, vec3(1.0), 0.62);
        float limb = pow(mu, 1.35);
        c = mix(uTint * 0.34, hot, limb) * (0.66 + 0.75 * cell * (0.5 + 0.5 * limb)) * (0.3 + 0.8 * own);
        c += hot * exp(-(1.0 - mu) * 9.0) * 0.34 * own;
      } else if (what < 3.5) {
        c = mix(uTint, vec3(1.0), 0.45) * (0.35 + 0.95 * own) * (0.55 + 0.6 * sat(dot(n, v))) + pow(sat(dot(n, half_v)), 60.0) * 0.6;
      } else if (what < 4.9) {
        // Crystal: it bends the room, a little differently for each colour, and carries the core's light along itself.
        vec3 r1 = refract(rd, n, 1.0 / 1.45);
        vec3 r2 = refract(rd, n, 1.0 / 1.5);
        vec3 r3 = refract(rd, n, 1.0 / 1.56);
        vec3 bent = vec3(room(r1).r, room(r2).g, room(r3).b);
        float inner = what > 4.2 ? 1.0 : 0.0;
        vec3 body_ = mix(uTint, mix(uTint, vec3(0.62, 0.6, 1.0), 0.5), inner);
        float grazing = 1.0 - sat(dot(n, v));
        float carried = lamp * 0.13 / (0.16 + d2) * (0.25 + 0.75 * sat(dot(n, lc)));
        c = body_ * (0.03 + carried) + bent * 0.3 * (0.4 + 0.6 * body_);
        c += room(reflect(rd, n)) * (0.05 + 0.95 * fres) * 0.9;
        c += body_ * pow(grazing, 1.8) * (0.16 + 0.42 * uLight.y) * mix(0.4, 1.0, own);
        c += vec3(1.0) * min(ggx(sat(dot(n, half_v)), 0.24), 12.0) * 0.03;
        clear = 0.52 * (1.0 - grazing * grazing) * (1.0 - fres);
      } else {
        float along = length(pos);
        c = uTint * (0.12 + 0.55 * exp(-along * 2.4)) * (0.3 + 0.7 * own);
      }
      c = min(c, vec3(0.78)) + (1.0 - exp(-max(c - 0.78, 0.0) / 0.22)) * 0.22;
      float take = cov * (1.0 - clear) * (1.0 - body.a);
      body += vec4(c * take, take);
    }
    if (!found || clear <= 0.0 || body.a > 0.97) break;
    // Out through the far face of what was just entered.
    for (int i = 0; i < 14; i++) {
      float d = scene(ro + rd * t).x;
      if (d > 0.0016) break;
      t += max(-d, 0.0032);
    }
    }
    // The core lights the air between the rings.
    float d = length(p - vec2(0.0));
    float k = (exp(-d * d * 14.0) * 0.16 + exp(-d * 4.2) * 0.05) * own * (0.35 + 0.8 * uLight.y) * (1.0 + 1.4 * loud) * (dark > 0.5 ? 1.0 : 0.4);
    vec4 air = resolveLight(uTint * k, k, 1.0, gl_FragCoord.xy);
    if (body.a > 0.003) acc = vec4(encodeSrgb(body.rgb / body.a) * body.a, body.a) + acc * (1.0 - body.a);
    acc = air + acc * (1.0 - air.a * 0.6);
    body = vec4(0.0);
  }
  if (body.a > 0.003) {
    float noise = (ign(gl_FragCoord.xy) - 0.5) / 255.0;
    acc = vec4((encodeSrgb(body.rgb / body.a) + noise) * body.a, body.a) + acc * (1.0 - body.a);
  }
  if (disc) acc *= 1.0 - smoothstep(76.0 - unit, 76.0 + unit, length(at - 80.0));
  o = vec4(min(acc.rgb, vec3(1.0)), sat(acc.a));
}

/** The optic. Every part lies at its own depth, so each slides against the others as it turns. */
vec4 lens(vec2 p, float px) {
  vec2 s = vec2(uPose.x, -uPose.y);
  vec2 g = vec2(uLook.x, -uLook.y);
  float open = uLook.z;
  float own = uLight.x;
  float loud = uForm.w;
  float blades = 6.0 + 2.0 * uForm.y;
  p = rot(uPose.z) * p;
  p /= vec2(cos(s.x), cos(s.y));
  float r = length(p);
  float edge = 0.93;
  float cov = 1.0 - smoothstep(edge - px, edge + px, r);
  if (cov <= 0.0) return vec4(0.0);
  vec3 c = vec3(0.0);
  vec2 dir = p / max(r, 1e-3);
  float facing = dot(dir, normalize(KEY.xy));

  // Barrel: a knurled ring, a step, and a throat that goes down in rings.
  float an = atan(p.y, p.x);
  float knurl = smoothstep(0.32, 0.5, abs(fract(an / TAU * 60.0) - 0.5));
  float outer = smoothstep(0.80, 0.80 + px * 1.5, r);
  float round_ = (r - 0.865) / 0.065;
  float tilt = clamp(round_, -1.0, 1.0);
  vec3 n = normalize(vec3(dir * tilt, sqrt(max(0.06, 1.0 - tilt * tilt))));
  n = normalize(n + vec3(s * 0.6, 0.0));
  vec3 half_v = normalize(KEY + vec3(0.0, 0.0, 1.0));
  vec3 metal = mix(vec3(0.27, 0.31, 0.31), uTint, 0.22);
  vec3 rim = metal * (0.05 + 0.4 * sat(dot(n, KEY))) * (1.0 - 0.5 * knurl) + (metal * 0.5 + 0.05) * min(ggx(sat(dot(n, half_v)), 0.27), 9.0) * 0.17 + room(reflect(vec3(0.0, 0.0, -1.0), n)) * metal * 0.42;

  vec2 q = p + s * 0.16;
  float rq = length(q);
  float step_ = fract((0.8 - rq) * 15.0);
  float throat = smoothstep(0.52, 0.8, rq);
  vec3 wall = metal * (0.02 + 0.12 * throat * (0.5 + 0.5 * dot(q / max(rq, 1e-3), -normalize(KEY.xy)))) * (0.6 + 0.4 * smoothstep(0.0, 0.25, step_) * smoothstep(1.0, 0.7, step_));
  wall += uTint * own * 0.05 * exp(-(rq - 0.45) * 6.0);

  // The eye at the bottom of it: a disc of light with a dark pupil, looking where it looks.
  vec2 e = p + s * 0.46 - g * 0.13;
  float re = length(e);
  float dilate = 0.135 + 0.03 * sat(own - 1.0) * 3.0 - 0.03 * uLight.z + 0.03 * loud;
  float ae = atan(e.y, e.x);
  float fibre = 0.72 + 0.28 * noise1(ae * 26.0 / PI + 40.0) + 0.2 * noise1(ae * 61.0 / PI);
  float irisA = smoothstep(0.42 + px, 0.42 - px, re) * smoothstep(dilate - px, dilate + 0.03, re);
  float fall = smoothstep(0.42, dilate, re);
  vec3 iris = uTint * fibre * (0.16 + 0.95 * fall * fall) * own * (0.8 + 0.7 * uLight.y);
  iris += mix(uTint, vec3(1.0), 0.5) * exp(-pow((re - dilate - 0.022) / 0.018, 2.0)) * own * 0.85;
  vec3 eye = mix(wall * 0.35, iris, irisA);
  eye += uTint * exp(-re * re * 26.0) * 0.06 * own;
  // The voice stands in the lens as a ring of eight waves.
  if (loud > 0.01) {
    float bend = 0.0;
    for (int k = 0; k < 8; k++) bend += uBands[k] * sin(float(k + 2) * ae + uLight.w * (1.7 + 0.8 * float(k)) * (mod(float(k), 2.0) < 0.5 ? 1.0 : -1.0)) / (1.0 + 0.5 * float(k));
    float ringR = 0.3 + 0.05 * tanh(bend);
    eye += mix(uTint, vec3(1.0), 0.6) * (1.0 - smoothstep(0.004, 0.004 + px * 1.6, abs(re - ringR))) * min(loud * 1.6, 1.0) * 0.9;
  }

  // The iris in front of it: blades that overlap, closing to a point when it blinks.
  vec2 b = p + s * 0.28 - g * 0.05;
  float rb = length(b);
  float ap = mix(-0.02, 0.47, open);
  float ab = atan(b.y, b.x) + (1.0 - open) * 1.1 + uForm.z * 0.05;
  float seg = TAU / blades;
  float idx = floor(ab / seg);
  float local = ab - (idx + 0.5) * seg;
  float hole = rb * cos(local * 0.72) - ap * cos(seg * 0.36);
  float bladeCov = smoothstep(-px, px, hole) * step(rb, 0.72);
  float lap = smoothstep(-0.5, 0.5, local / seg);
  vec3 blade = metal * (0.05 + 0.2 * lap) * (0.7 + 0.5 * sat(facing * 0.5 + 0.5)) + metal * 0.35 * exp(-pow(hole / 0.012, 2.0)) * (0.35 + 0.65 * sat(0.5 + 0.5 * cos(ab + 2.2)));
  blade *= 1.0 - 0.55 * smoothstep(0.42, 0.5, abs(local / seg));
  blade += uTint * own * 0.09 * exp(-max(hole, 0.0) * 9.0) * open;
  vec3 inside = mix(eye, blade, bladeCov);
  inside = mix(inside, wall, smoothstep(0.60, 0.66, rb));
  c = mix(inside, rim, outer);
  c *= 1.0 - 0.6 * exp(-pow((r - 0.795) / 0.022, 2.0));

  // The glass over all of it: a dome with a coating a few hundred nanometres thick.
  if (r < 0.8) {
    vec2 d = p / 0.8;
    vec3 ng = normalize(vec3(d * 0.72 + s * 0.5, sqrt(max(0.05, 1.0 - 0.52 * dot(d, d)))));
    float cosv = sat(ng.z);
    float fr = 0.035 + 0.96 * pow(1.0 - cosv, 5.0);
    vec3 coat = mix(vec3(1.0), film(cosv, 0.94), 0.34);
    vec3 seen = room(reflect(vec3(0.0, 0.0, -1.0), ng));
    c += seen * coat * fr * 1.7 + coat * uTint * pow(1.0 - cosv, 2.4) * 0.16;
    c += vec3(1.0) * min(ggx(sat(dot(ng, half_v)), 0.14), 40.0) * 0.013;
    vec2 ghost = p + (KEY.xy * 0.34 + s * 0.6);
    c += film(0.8, 1.3) * exp(-dot(ghost, ghost) * 190.0) * 0.12 * (0.4 + 0.6 * open);
  }
  c = min(c, vec3(0.78)) + (1.0 - exp(-max(c - 0.78, 0.0) / 0.22)) * 0.22;
  return vec4(c * cov, cov);
}
`;

const PROGRAM = { key: "sigil", fs: FS };
const bandScratch = new Float32Array(8);

/** Draws a sigil on `target`. False when the GPU cannot take it now. */
export function paintSigil(target: CanvasRenderingContext2D, frame: SigilFrame): boolean {
  const side = Math.round(frame.backing);
  return photonStage.paint(target, side, side, (stage) => {
    const program = stage.program(PROGRAM);
    if (!program) return false;
    const gl = stage.gl;
    stage.bindEmptyVao();
    gl.useProgram(program.handle);
    for (let i = 0; i < 8; i += 1) bandScratch[i] = frame.bands[i] ?? 0;
    const { pose } = frame;
    program
      .f4("uView", side, frame.dark ? 1 : 0, frame.disc ? 1 : 0, Math.max(16, Math.min(64, Math.round(frame.steps))))
      .f4("uPose", pose.yaw, pose.pitch, pose.roll, pose.heave)
      .f4("uLook", pose.gazeX, pose.gazeY, pose.open, pose.lean)
      .f4("uLight", pose.light, frame.glow, pose.activity, frame.timeSec % 1800)
      .f4("uForm", FORM[frame.form], Math.max(0, Math.min(3, Math.round(frame.detail))), frame.spin, Math.max(frame.voice, frame.mic))
      .f3("uTint", frame.tint)
      .fv1("uBands", bandScratch);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return true;
  });
}
