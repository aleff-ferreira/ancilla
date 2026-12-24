/** GLSL ES 3.00 pieces shared by every photon program. Colour is linear-light sRGB until `encode`. */

export const GLSL_HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

/** One oversized triangle: no vertex buffer, no diagonal seam. */
export const FULLSCREEN_VS = `${GLSL_HEAD}
out vec2 vUv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

export const GLSL_COMMON = `
const float PI = 3.14159265359;
const float TAU = 6.28318530718;

float sat(float x) { return clamp(x, 0.0, 1.0); }

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float hash21(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

/** Smooth 1-D value noise in 0..1. */
float noise1(float x) {
  float i = floor(x);
  float f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(hash11(i), hash11(i + 1.0), f);
}

float noise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
}

mat2 rot(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

vec3 encodeSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

/** Interleaved gradient noise: a fixed screen-space pattern, so dithering never shimmers. */
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

/** Film-like shoulder per channel: a saturated hue rolls towards white as it gets hot instead of clipping flat. */
vec3 shoulder(vec3 e) { return 1.0 - exp(-max(e, 0.0)); }

/**
 * Light leaving the canvas over the page. On a dark page it is emission: the colour rolls off and its brightest channel
 * is the coverage. On a light page emission has nowhere to go, so the same energy is read as dye: optical density over
 * the paper (Beer-Lambert), in the mean colour of what was deposited there.
 */
vec4 resolveLight(vec3 e, float w, float dark, vec2 frag) {
  float n = (ign(frag) - 0.5) / 255.0;
  if (dark > 0.5) {
    vec3 c = encodeSrgb(shoulder(e));
    float a = max(c.r, max(c.g, c.b));
    if (a < 0.0022) return vec4(0.0);
    a = sat(a + n);
    return vec4(min(c + n, vec3(a)), a);
  }
  float d = 1.0 - exp(-max(w, 0.0) * 1.15);
  if (d < 0.0022) return vec4(0.0);
  vec3 tint = encodeSrgb(e / max(w, 1e-4));
  d = sat(d + n);
  return vec4(tint * d, d);
}
`;

/** Distance functions in the plane. */
export const GLSL_SDF2 = `
float sdBox2(vec2 p, vec2 b) {
  vec2 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}
float sdRound2(vec2 p, vec2 b, float r) { return sdBox2(p, b - r) - r; }
float sdSeg2(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0));
}
/** Regular hexagon with a vertex at the top; r is the inradius. */
float sdHex2(vec2 p, float r) {
  const vec3 k = vec3(-0.866025404, 0.5, 0.577350269);
  p = abs(p.yx);
  p -= 2.0 * min(dot(k.xy, p), 0.0) * k.xy;
  p -= vec2(clamp(p.x, -k.z * r, k.z * r), r);
  return length(p) * sign(p.y);
}
`;
