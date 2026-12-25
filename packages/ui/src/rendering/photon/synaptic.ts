import type { SynapticConvergenceSpec, SynapticFaultLineItem, SynapticEdgeKind } from "../opticalField.js";
import { SPIKE_SLOTS, hashSeed, recombined, sampleConduit, type SynapticDynamics } from "./dynamics.js";
import { GLSL_COMMON, GLSL_HEAD, GLSL_SDF2 } from "./glsl.js";
import type { LinearRgb, PhotonPalette } from "./palette.js";
import { photonStage, type PhotonStage } from "./stage.js";

/**
 * Draws a synaptic field on the photon stage. Conduits are ribbons with arc length along them and distance across, so a
 * fragment knows exactly where it is on the fibre: a glass sheath with nodes between its segments, guided light inside,
 * and spikes whose crest, body and wake separate in colour the way a pulse spreads in a dispersive guide. Cards are cut
 * out of the light before it is spread, so fibres pass behind them while their glow still falls on them.
 */

export interface FieldCard {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly r?: number;
}

/** Measures elements in a host's own css px, whatever zoom the page is at. Null while the host has no box. */
export function localFrame(host: HTMLElement): ((el: Element, radius?: number) => FieldCard) | null {
  const box = host.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const k = host.offsetWidth > 0 ? host.offsetWidth / box.width : 1;
  return (el, radius) => {
    const r = el.getBoundingClientRect();
    return {
      x: (r.left - box.left) * k - host.clientLeft,
      y: (r.top - box.top) * k - host.clientTop,
      w: r.width * k,
      h: r.height * k,
      ...(radius === undefined ? {} : { r: radius }),
    };
  };
}

export interface SynapticFieldFrame {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly backingWidth: number;
  readonly backingHeight: number;
  readonly timeSec: number;
  readonly still: boolean;
  readonly dynamics: SynapticDynamics;
  readonly palette: PhotonPalette;
  readonly faultLines?: readonly SynapticFaultLineItem[];
  readonly convergence?: SynapticConvergenceSpec | null;
  /** The card the convergence is drawn around. */
  readonly convergenceCard?: FieldCard | null;
  /** True while results are being merged: the fringes then run inward. */
  readonly converging?: boolean;
  readonly harborAlert?: boolean;
  readonly cards?: readonly FieldCard[];
  readonly lattice?: boolean;
  /** Shifts the field inside its canvas, css px: room for light to fall outside the element. */
  readonly origin?: { readonly x: number; readonly y: number };
}

/** Eight agents over three waves, each given all of the wave before, make some 160 conduits. */
export const MAX_ROWS = 256;
const ROW_TEXELS = 12;
const HALF = 17;
const VERTEX_FLOATS = 7;
const MAX_CARDS = 24;

const KIND: Readonly<Record<SynapticEdgeKind, number>> = { data: 0, verify: 1, debate: 2, repair: 3, hedge: 4, canary: 5, lead: 6, synth: 7 };
const KIND_CONTESTED = 8;
const KIND_FALSIFIED = 9;

const RIBBON_VS = `${GLSL_HEAD}
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aSD;
layout(location = 2) in vec2 aNormal;
layout(location = 3) in float aRow;
uniform vec4 uView; // css width, css height, css px per device px, time
uniform vec2 uOrigin;
out vec2 vSD;
out vec2 vN;
flat out int vRow;
void main() {
  vSD = aSD;
  vN = aNormal;
  vRow = int(aRow + 0.5);
  vec2 p = (aPos + uOrigin) / uView.xy * 2.0 - 1.0;
  gl_Position = vec4(p.x, -p.y, 0.0, 1.0);
}
`;

const RIBBON_FS = `${GLSL_HEAD}${GLSL_COMMON}
in vec2 vSD;
in vec2 vN;
flat in int vRow;
out vec4 o;
uniform vec4 uView;
uniform vec2 uLook; // dark, moving
uniform sampler2D uData;
uniform vec3 uCore;
uniform vec3 uCrest;
uniform vec3 uWake;

vec4 at(int x) { return texelFetch(uData, ivec2(x, vRow), 0); }

vec3 gE;
float gW;
void deposit(vec3 c, float k) { gE += c * k; gW += k; }

void main() {
  vec4 far = at(0);    // colour, level
  vec4 near = at(1);   // colour at the source, weight
  vec4 form = at(2);   // length, grown, kind, seed
  vec4 mark = at(3);   // dash on, dash off, phase, arm separation
  vec4 mode = at(4);   // live, gate position, fade, standing
  float px = uView.z;
  float t = uView.w;
  float len = form.x;
  float s = vSD.x;
  float d = vSD.y;
  float x = clamp(s / len, 0.0, 1.0);
  float seed = form.w;
  float kind = form.z;
  float weight = near.w;
  vec3 tone = mix(near.rgb, far.rgb, smoothstep(0.02, 0.9, x));

  // What exists of it so far, and the bright end it grows by.
  float tip = form.y * len;
  float exists = form.y >= 0.999 ? 1.0 : 1.0 - smoothstep(tip - 0.8, tip + 0.8, s);

  bool fault = kind > 7.5;
  if (fault) {
    // A taut line between two claims that cannot both hold: it vibrates in place and carries nothing.
    float env = sin(PI * x);
    d += 1.9 * env * sin(s * TAU / max(18.0, len / 5.0)) * (uLook.y > 0.5 ? cos(t * 4.6 + seed * 9.0) * (0.75 + 0.25 * sin(t * 0.83)) : 0.55);
  }

  float beyond = max(max(-s, s - len), 0.0);
  // A check in progress splits into two arms, like an interferometer; once the verdict is in they close again.
  float arm = mark.w * smoothstep(0.0, 1.0, mode.x) * smoothstep(0.18, 0.34, x) * (1.0 - smoothstep(0.62, 0.78, x));
  float off = arm > 0.02 ? min(abs(d - arm), abs(d + arm)) : abs(d);
  float r = length(vec2(off, beyond));

  float on = 1.0;
  if (mark.x > 0.0) {
    float m = mod(s, mark.x + mark.y);
    on = smoothstep(0.0, px * 1.5, m) * (1.0 - smoothstep(mark.x - px * 1.5, mark.x, m));
  }

  // The sheath: one length of glass at rest. It has bare nodes at uneven intervals, seen only while a spike hops them.
  float pitch = len / max(2.0, floor(len / 21.0));
  float link = floor(s / pitch);
  float gap = abs(s - (link + 0.5 + (hash11(link + seed * 613.0) - 0.5) * 0.44) * pitch);
  float bare = 1.0 - smoothstep(0.7, 2.1, gap);
  float inside = beyond > 0.0 ? 0.0 : 1.0;
  float tube = 1.75 * mix(1.0, weight, 0.5);
  float wall = 1.0 - smoothstep(0.16, 0.16 + px * 1.2, abs(r - tube));
  vec2 n = normalize(vN) * sign(d);
  float facing = 0.35 + 0.65 * sat(dot(n, vec2(-0.6247, -0.7809)));
  float gloss = exp(-pow((r - tube * 0.45) / 0.5, 2.0)) * sat(dot(n, vec2(-0.6247, -0.7809)));

  // Spikes: a narrow hot crest, a body in the conduit's own colour, a wake that falls behind into the brand's green.
  float crest = 0.0;
  float body = 0.0;
  float wake = 0.0;
  float rest = 0.0;
  for (int i = 0; i < ${SPIKE_SLOTS}; i++) {
    vec4 k = at(5 + i);
    if (k.y <= 0.001) continue;
    float gone = k.z > 0.5 ? len - s : s;
    float u = k.x - gone;
    if (u < -8.0) continue;
    float age = sat(k.x / len);
    float spread = 1.0 + 0.55 * age;
    crest += k.y * exp(-pow((u - 1.6) / (2.5 * spread), 2.0));
    float rise = smoothstep(-3.0, 1.6, u);
    body += k.y * rise * exp(-max(u, 0.0) / (11.0 * spread));
    wake += k.y * rise * exp(-max(u, 0.0) / (34.0 * spread));
    rest += k.y * 0.42 * exp(-pow((u - 64.0) / 26.0, 2.0));
  }

  // Guided light: an open conduit is lit along its length and drifts like something alive, never in a pattern.
  float drift = 1.0;
  if (mode.x > 0.002) {
    float flow = t * (uLook.y > 0.5 ? 1.0 : 0.0);
    float a = noise1(s * 0.043 - flow * 0.92 + seed * 71.0);
    float b = noise1(s * 0.117 + flow * 0.37 + seed * 37.0);
    drift = mix(1.0, 0.34 + 1.25 * a * a + 0.42 * b, mode.x);
  }
  float guided = far.w * drift * (1.0 - min(rest, 0.62));
  // Two answers meeting head on: the light stands instead of travelling.
  float stand = mix(1.0, 0.1 + 1.7 * pow(cos(s * PI / 5.0), 2.0), mode.w);
  if (mark.w > 0.0) {
    // After two arms recombine, what is left says whether they agreed.
    float after = smoothstep(0.74, 0.84, x);
    float kept = mix(1.0, 0.06 + 1.34 * mark.z, after);
    guided *= kept;
    crest *= kept;
    body *= kept;
    wake *= kept;
  }

  float core = 0.5 * mix(1.0, weight, 0.6);
  core += 0.26 * min(body, 1.2);
  // Every falloff reaches zero inside the ribbon, so its edge is never seen.
  float window = 1.0 - smoothstep(${(HALF * 0.42).toFixed(2)}, ${(HALF * 0.96).toFixed(2)}, r);
  float beam = exp(-(r * r) / (2.0 * core * core));
  float skin = exp(-r / 2.1) * window;
  float air = exp(-r / 5.6) * window;
  // Dashes and standing light shape the beam; the haze around it stays even.
  float haze = mix(1.0, 0.55, step(0.001, mark.x));
  // Work that is over leaves cooled glass: the fibre keeps its light and lets go of the air around it.
  float warm = mix(0.3, 1.0, mode.x);

  gE = vec3(0.0);
  gW = 0.0;
  float opened = 1.0 - bare * min(body, 1.0) * 0.8;
  float glass = (wall * facing * 0.3 + gloss * 0.16) * inside * opened * on * (0.5 + 0.55 * far.w);
  deposit(mix(tone, uCrest, 0.22), glass);
  if (fault) {
    float cut = kind > 8.5 ? smoothstep(2.0, 5.0, abs(s - len * 0.5)) : 1.0;
    deposit(far.rgb, (beam * 0.95 * on + skin * 0.09) * cut);
  } else {
    deposit(tone, guided * stand * on * beam * 0.5);
    deposit(tone, guided * haze * warm * (skin * 0.05 + air * 0.006));
    deposit(tone, bare * inside * exp(-(r * r) / 1.3) * on * min(body, 1.4));
    deposit(uWake, wake * (beam * 0.4 * on + skin * 0.07 * haze));
    deposit(tone, body * (beam * 1.25 * on + (skin * 0.2 + air * 0.035) * haze));
    deposit(uCore, crest * beam * 1.15);
    // Imperfections in the glass throw a little of a passing spike out sideways.
    float cell = floor(s / 2.6);
    float h = hash11(cell + seed * 913.0);
    if (h > 0.8 && beyond <= 0.0) {
      float side = (hash11(cell * 1.7 + seed * 311.0) - 0.5) * 7.0;
      vec2 q = vec2((fract(s / 2.6) - 0.5) * 2.6, d - side);
      deposit(uCrest, (crest * 0.9 + body * 0.55) * exp(-dot(q, q) / 0.32) * (h - 0.8) * 5.0);
    }
  }
  if (form.y < 0.999 && form.y > 0.0) {
    float g = s - tip;
    deposit(uCrest, exp(-(g * g + off * off) / 3.2) * 1.5 + exp(-length(vec2(g, off)) / 3.6) * 0.2 * window);
  }
  float keep = exists * mode.z;
  o = vec4(gE, gW) * keep;
}
`;

const QUAD_VS = `${GLSL_HEAD}
layout(location = 0) in vec4 aBox;   // centre, half size
layout(location = 1) in vec4 aForm;  // angle, type or radius, p1, p2
layout(location = 2) in vec4 aColor; // colour, strength
uniform vec4 uView;
uniform vec2 uOrigin;
out vec2 vQ;
flat out vec2 vHalf;
flat out vec4 vForm;
flat out vec4 vColor;
void main() {
  vec2 c = vec2(gl_VertexID == 1 || gl_VertexID == 3 ? 1.0 : -1.0, gl_VertexID >= 2 ? 1.0 : -1.0);
  vec2 pad = aBox.zw + uView.z;
  vec2 q = c * pad;
  float ca = cos(aForm.x);
  float sa = sin(aForm.x);
  vec2 p = aBox.xy + uOrigin + vec2(ca * q.x - sa * q.y, sa * q.x + ca * q.y);
  vQ = q;
  vHalf = aBox.zw;
  vForm = aForm;
  vColor = aColor;
  p = p / uView.xy * 2.0 - 1.0;
  gl_Position = vec4(p.x, -p.y, 0.0, 1.0);
}
`;

/** A spike's head is drawn as its own round light at the place it has reached, so a tight bend cannot fold it into a fan. */
const HEAD = 7;

const CUT_FS = `${GLSL_HEAD}${GLSL_SDF2}
in vec2 vQ;
flat in vec2 vHalf;
flat in vec4 vForm;
flat in vec4 vColor;
out vec4 o;
uniform vec4 uView;
void main() {
  float d = sdRound2(vQ, vHalf, min(vForm.y, min(vHalf.x, vHalf.y)));
  o = vec4(0.0, 0.0, 0.0, (1.0 - smoothstep(-uView.z, 0.0, d)) * vColor.a);
}
`;

const GLYPH_FS = `${GLSL_HEAD}${GLSL_COMMON}${GLSL_SDF2}
in vec2 vQ;
flat in vec2 vHalf;
flat in vec4 vForm;
flat in vec4 vColor;
out vec4 o;
uniform vec4 uView;
uniform vec3 uCore;
float line(float d, float w) { return 1.0 - smoothstep(w, w + uView.z * 1.25, abs(d)); }
float fill(float d) { return 1.0 - smoothstep(-uView.z * 0.6, uView.z * 0.6, d); }
void main() {
  float type = vForm.y;
  float a = vForm.z;
  float b = vForm.w;
  vec2 q = vQ;
  float r = length(q);
  vec3 c = vColor.rgb;
  vec3 e = vec3(0.0);
  float w = 0.0;
  if (type < 0.5) {
    // A port. Charge arrives, is held for a moment, and leaves as one ring.
    float open = a;
    float charge = b;
    float window = 1.0 - smoothstep(vHalf.x * 0.5, vHalf.x * 0.96, r);
    float k = line(r - 2.9, 0.1) * (0.34 + 0.3 * open) + exp(-r * r / 1.25) * (0.22 + 0.7 * open) + exp(-r / 2.4) * 0.07 * open * window;
    k += exp(-r * r / 3.0) * charge * 1.1 + exp(-r / 3.6) * charge * 0.16 * window;
    float ring = 3.0 + 9.5 * (1.0 - sat(charge));
    k += line(r - ring, 0.12) * charge * charge * 0.6;
    e = c * k + uCore * exp(-r * r / 0.9) * charge * 1.5;
    w = k + exp(-r * r / 0.9) * charge * 1.5;
  } else if (type < 1.5) {
    // A transistor gate on the line: a diamond whose channel opens while the conduit carries work.
    float d = (abs(q.x) + abs(q.y) - 4.1) * 0.7071;
    float inner = (abs(q.x) + abs(q.y) - 2.5 * a) * 0.7071;
    float k = line(d, 0.12) * (0.42 + 0.3 * a) + fill(inner) * 0.5 * a + exp(-r * r / 4.0) * b * 0.9;
    e = c * k + uCore * exp(-r * r / 1.3) * b * 1.5;
    w = k + exp(-r * r / 1.3) * b * 1.5;
  } else if (type < 2.5) {
    float k = fill(sdBox2(vec2(abs(q.x) - 2.1, q.y), vec2(0.32, 3.1))) * (0.5 + 0.5 * a);
    e = c * k;
    w = k;
  } else if (type < 3.5) {
    float k = (1.0 - smoothstep(0.32, 0.32 + uView.z * 1.25, min(sdSeg2(q, vec2(-2.4, -2.9), vec2(1.6, 0.0)), sdSeg2(q, vec2(1.6, 0.0), vec2(-2.4, 2.9))))) * (0.5 + 0.5 * a);
    e = c * k;
    w = k;
  } else if (type < 4.5) {
    // Stopped: a closed ring with a stroke through it.
    float k = line(r - 4.1, 0.34) + (1.0 - smoothstep(0.34, 0.34 + uView.z * 1.25, sdSeg2(q, vec2(-2.6, 2.6), vec2(2.6, -2.6))));
    e = c * min(k, 1.0) * 0.95;
    w = min(k, 1.0) * 0.95;
  } else if (type < 5.5) {
    float d = (abs(q.x) + abs(q.y) - 4.4) * 0.7071;
    float k = line(d, 0.22) * 0.9 + exp(-r * r / 1.6) * 0.5 + exp(-r / 3.0) * 0.08 * (1.0 - smoothstep(6.0, 11.0, r));
    e = c * k;
    w = k;
  } else if (type > 6.5) {
    // The head of a spike: hot where it is, stretched a little along its way, gone within a few pixels.
    float window = 1.0 - smoothstep(vHalf.x * 0.4, vHalf.x * 0.96, r);
    float hot = exp(-(q.x * q.x * 0.16 + q.y * q.y * 0.62));
    float halo = exp(-length(vec2(q.x * 0.78, q.y)) / 2.5) * window;
    e = uCore * hot * a * 1.9 + c * halo * a * 0.62;
    w = hot * a * 1.9 + halo * a * 0.62;
  } else {
    // A corner of the frame drawn when a boundary was crossed.
    float k = 1.0 - smoothstep(0.7, 0.7 + uView.z * 1.25, min(sdSeg2(q, vec2(-5.0, -5.0), vec2(5.0, -5.0)), sdSeg2(q, vec2(-5.0, -5.0), vec2(-5.0, 5.0))));
    e = c * k * a;
    w = k * a;
  }
  o = vec4(e, w) * vColor.a;
}
`;

const CONVERGE_FS = `${GLSL_HEAD}${GLSL_COMMON}${GLSL_SDF2}
in vec2 vQ;
flat in vec2 vHalf;
flat in vec4 vForm;
flat in vec4 vColor;
out vec4 o;
uniform vec4 uView;
uniform vec4 uCard;   // half width, half height, radius, moving inward
uniform vec4 uScore;  // agreement, verified share, unshared evidence (negative: not reported), unresolved
uniform vec3 uCore;
uniform vec3 uVerified;
uniform vec3 uRecall;

/** Arc length round the card, clockwise from the middle of its top edge, of the outline point nearest to p; y is its total. */
vec2 along(vec2 p, vec2 b, float r) {
  vec2 h = b - r;
  float q = 0.5 * PI * r;
  float total = 4.0 * (h.x + h.y) + 4.0 * q;
  vec2 a = abs(p);
  float s;
  // Quarter from the top middle to the right middle, then mirrored round.
  vec2 e = vec2(a.x, a.y);
  if (e.x > h.x && e.y > h.y) s = h.x + r * atan(e.x - h.x, e.y - h.y);
  else if (e.y - b.y > e.x - b.x) s = min(e.x, h.x);
  else s = h.x + q + (h.y - min(e.y, h.y));
  float quarter = total * 0.25;
  if (p.x >= 0.0 && p.y < 0.0) return vec2(s, total);
  if (p.x >= 0.0) return vec2(2.0 * quarter - s, total);
  if (p.y >= 0.0) return vec2(2.0 * quarter + s, total);
  return vec2(total - s, total);
}

float stroke(float d, float w) { return 1.0 - smoothstep(w, w + uView.z * 1.3, abs(d)); }

void main() {
  vec2 b = uCard.xy;
  float d = sdRound2(vQ, b, uCard.z);
  if (d < 0.6) { o = vec4(0.0); return; }
  vec2 q = along(vQ, b + 4.0, uCard.z + 4.0);
  float turn = q.x / q.y;
  float t = uView.w;
  vec3 e = vec3(0.0);
  float w = 0.0;
  float k = stroke(d - 4.0, 0.06) * 0.1;
  e += vColor.rgb * k; w += k;

  // The share of the outline that is lit is the score as reported, no more.
  float edge = uView.z * 1.4 / q.y;
  float lit = step(0.002, uScore.x) * (1.0 - smoothstep(uScore.x - edge, uScore.x + edge, turn));
  if (uScore.w > 0.5) lit *= 0.35 + 0.65 * step(0.38, fract(q.x / 9.0));
  float head = step(0.002, uScore.x) * step(uScore.x, 0.998) * exp(-pow((turn - uScore.x) * q.y / 1.9, 2.0));
  k = lit * (stroke(d - 4.0, 0.12) * 0.42 + exp(-abs(d - 4.0) / 1.2) * 0.018);
  e += vColor.rgb * k; w += k;
  k = head * exp(-pow((d - 4.0) / 0.8, 2.0)) * 0.85;
  e += uCore * k; w += k;
  float cov = step(0.002, uScore.y) * (1.0 - smoothstep(uScore.y - edge, uScore.y + edge, turn));
  k = cov * stroke(d - 6.6, 0.0) * 0.2;
  e += uVerified * k; w += k;
  if (uScore.z >= 0.0) {
    float rec = step(0.002, uScore.z) * (1.0 - smoothstep(uScore.z - edge, uScore.z + edge, turn));
    k = rec * stroke(d - 9.2, 0.02) * 0.26;
    e += uRecall * k; w += k;
  }

  // Fringes: answers that agree interfere clearly, answers that do not wash the pattern out. Contrast is the score.
  float far = d - 11.5;
  if (far > -2.0) {
    float v = uScore.x * (uScore.w > 0.5 ? 0.45 : 1.0);
    float run = uCard.w > 0.5 ? t * 3.4 : 0.0;
    float wave = 0.5 + 0.5 * v * cos((far * TAU) / 5.2 + run);
    float bright = pow(wave, mix(1.0, 4.0, v));
    float edgeFade = 1.0 - smoothstep(18.0, 31.0, far);
    k = bright * exp(-max(far, 0.0) / 6.2) * smoothstep(-2.0, 1.5, far) * edgeFade * (uCard.w > 0.5 ? 0.085 : 0.0);
    e += vColor.rgb * k; w += k;
  }
  o = vec4(e, w) * vColor.a;
}
`;

const RIBBON = { key: "synaptic-ribbon", vs: RIBBON_VS, fs: RIBBON_FS };
const CUT = { key: "synaptic-cut", vs: QUAD_VS, fs: CUT_FS };
const GLYPH = { key: "synaptic-glyph", vs: QUAD_VS, fs: GLYPH_FS };
const CONVERGE = { key: "synaptic-converge", vs: QUAD_VS, fs: CONVERGE_FS };

interface Buffers {
  epoch: number;
  ribbonVao: WebGLVertexArrayObject;
  ribbonVbo: WebGLBuffer;
  quadVao: WebGLVertexArrayObject;
  quadVbo: WebGLBuffer;
  data: WebGLTexture;
}

let buffers: Buffers | null = null;
let ribbonScratch = new Float32Array(8192 * VERTEX_FLOATS);
const rowScratch = new Float32Array(MAX_ROWS * ROW_TEXELS * 4);
const quadScratch: number[] = [];
const cardScratch = new Float32Array(MAX_CARDS * 4);

function ensureBuffers(stage: PhotonStage): Buffers | null {
  if (buffers && buffers.epoch === stage.epoch) return buffers;
  const gl = stage.gl;
  const ribbonVao = gl.createVertexArray();
  const ribbonVbo = gl.createBuffer();
  const quadVao = gl.createVertexArray();
  const quadVbo = gl.createBuffer();
  const data = gl.createTexture();
  if (!ribbonVao || !ribbonVbo || !quadVao || !quadVbo || !data) return null;
  gl.bindVertexArray(ribbonVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, ribbonVbo);
  const stride = VERTEX_FLOATS * 4;
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 8);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 16);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 24);
  gl.bindVertexArray(quadVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
  for (let i = 0; i < 3; i += 1) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 48, i * 16);
    gl.vertexAttribDivisor(i, 1);
  }
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, data);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, ROW_TEXELS, MAX_ROWS);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  stage.bindEmptyVao();
  buffers = { epoch: stage.epoch, ribbonVao, ribbonVbo, quadVao, quadVbo, data };
  return buffers;
}

function setTexel(row: number, col: number, a: number, b: number, c: number, d: number): void {
  const i = (row * ROW_TEXELS + col) * 4;
  rowScratch[i] = a;
  rowScratch[i + 1] = b;
  rowScratch[i + 2] = c;
  rowScratch[i + 3] = d;
}

/** Writes one ribbon as a strip, joined to the one before it by two repeated vertices. */
function writeRibbon(points: Float32Array, length: number, row: number, at: number): number {
  const n = points.length / 2 - 1;
  const need = at + (n + 3) * 2 + 2;
  if (need * VERTEX_FLOATS > ribbonScratch.length) {
    const bigger = new Float32Array(Math.ceil(need * 1.5) * VERTEX_FLOATS);
    bigger.set(ribbonScratch);
    ribbonScratch = bigger;
  }
  let v = at;
  const put = (x: number, y: number, s: number, d: number, nx: number, ny: number) => {
    const i = v * VERTEX_FLOATS;
    ribbonScratch[i] = x;
    ribbonScratch[i + 1] = y;
    ribbonScratch[i + 2] = s;
    ribbonScratch[i + 3] = d;
    ribbonScratch[i + 4] = nx;
    ribbonScratch[i + 5] = ny;
    ribbonScratch[i + 6] = row;
    v += 1;
  };
  for (let i = -1; i <= n + 1; i += 1) {
    const k = Math.max(0, Math.min(n, i));
    const a = Math.max(0, k - 1);
    const b = Math.min(n, k + 1);
    let tx = (points[b * 2] as number) - (points[a * 2] as number);
    let ty = (points[b * 2 + 1] as number) - (points[a * 2 + 1] as number);
    const m = Math.hypot(tx, ty) || 1;
    tx /= m;
    ty /= m;
    const nx = -ty;
    const ny = tx;
    const past = i < 0 ? -HALF : i > n ? HALF : 0;
    const x = (points[k * 2] as number) + tx * past;
    const y = (points[k * 2 + 1] as number) + ty * past;
    const s = (length * k) / n + past;
    if (i === -1 && at > 0) {
      // Degenerate join: the last vertex of the strip before, then the first of this one.
      const last = (at - 1) * VERTEX_FLOATS;
      put(ribbonScratch[last] as number, ribbonScratch[last + 1] as number, 0, 0, 0, 1);
      put(x + nx * HALF, y + ny * HALF, s, HALF, nx, ny);
    }
    put(x + nx * HALF, y + ny * HALF, s, HALF, nx, ny);
    put(x - nx * HALF, y - ny * HALF, s, -HALF, nx, ny);
  }
  return v;
}

const faultCache = new WeakMap<SynapticFaultLineItem, { points: Float32Array; length: number }>();

function faultCurve(line: SynapticFaultLineItem, index: number): { points: Float32Array; length: number } {
  const known = faultCache.get(line);
  if (known) return known;
  const dx = line.to.x - line.from.x;
  const dy = line.to.y - line.from.y;
  const len = Math.hypot(dx, dy) || 1;
  const bow = Math.min(30, Math.max(12, len * 0.18)) * (index % 2 === 0 ? 1 : -1);
  const cx = (line.from.x + line.to.x) * 0.5 - (dy / len) * bow;
  const cy = (line.from.y + line.to.y) * 0.5 + (dx / len) * bow;
  const third = (a: number, c: number) => a + (c - a) * (2 / 3);
  const made = sampleConduit({
    from: line.from,
    to: line.to,
    c1: { x: third(line.from.x, cx), y: third(line.from.y, cy) },
    c2: { x: third(line.to.x, cx), y: third(line.to.y, cy) },
  });
  faultCache.set(line, made);
  return made;
}

function pushQuad(x: number, y: number, hw: number, hh: number, angle: number, form: number, p1: number, p2: number, color: LinearRgb | readonly number[], strength: number): void {
  quadScratch.push(x, y, hw, hh, angle, form, p1, p2, color[0] as number, color[1] as number, color[2] as number, strength);
}

function flushQuads(stage: PhotonStage, b: Buffers): number {
  const count = quadScratch.length / 12;
  if (count === 0) return 0;
  const gl = stage.gl;
  gl.bindVertexArray(b.quadVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, b.quadVbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(quadScratch), gl.STREAM_DRAW);
  quadScratch.length = 0;
  return count;
}

/** The place `t` of the way along a polyline of evenly spaced points, and the direction it runs in there. */
function alongPolyline(points: Float32Array, t: number): { x: number; y: number; angle: number } {
  const n = points.length / 2 - 1;
  const at = Math.max(0, Math.min(1, t)) * n;
  const i = Math.min(n - 1, Math.floor(at));
  const f = at - i;
  const x0 = points[i * 2] as number;
  const y0 = points[i * 2 + 1] as number;
  const dx = (points[i * 2 + 2] as number) - x0;
  const dy = (points[i * 2 + 3] as number) - y0;
  return { x: x0 + dx * f, y: y0 + dy * f, angle: Math.atan2(dy, dx) };
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

/** Draws the field onto `target`. False when the GPU cannot take it now; the caller then draws the 2D version. */
export function paintSynapticField(target: CanvasRenderingContext2D, frame: SynapticFieldFrame): boolean {
  return photonStage.paint(target, frame.backingWidth, frame.backingHeight, (stage) => {
    const ribbon = stage.program(RIBBON);
    const cut = stage.program(CUT);
    const glyph = stage.program(GLYPH);
    const converge = stage.program(CONVERGE);
    if (!ribbon || !cut || !glyph || !converge || !stage.supportsHdr) return false;
    const b = ensureBuffers(stage);
    if (!b) return false;
    const gl = stage.gl;
    const { dynamics, palette, width, height } = frame;
    const { backingWidth: bw, backingHeight: bh } = frame;
    const px = width / bw;
    const time = frame.timeSec % 3600;
    const ox = frame.origin?.x ?? 0;
    const oy = frame.origin?.y ?? 0;
    const tones = palette.tones;

    // Geometry and state, one row per conduit.
    let vertices = 0;
    let row = 0;
    for (const c of dynamics.conduits.values()) {
      if (row >= MAX_ROWS) break;
      const kind = c.item.kind ?? "data";
      const stopped = Boolean(c.item.abortedStale);
      const dash: readonly [number, number] = stopped ? [4, 3.4] : kind === "hedge" || kind === "canary" ? [5.5, 3.5] : [0, 0];
      setTexel(row, 0, c.color[0], c.color[1], c.color[2], c.level);
      const near = stopped ? c.color : c.source;
      setTexel(row, 1, near[0], near[1], near[2], c.item.weight ?? 1);
      setTexel(row, 2, c.length, c.grow, KIND[kind], c.seed);
      setTexel(row, 3, dash[0], dash[1], c.phase, kind === "verify" && c.length > 34 ? 3.3 : 0);
      setTexel(row, 4, c.live, c.item.gateAt ?? -1, c.fade, kind === "debate" ? 1 : 0);
      for (let i = 0; i < SPIKE_SLOTS; i += 1) {
        const s = c.spikes[i];
        if (s) setTexel(row, 5 + i, s.at, s.at < -6 ? 0 : s.energy, s.reverse ? 1 : 0, 0);
        else setTexel(row, 5 + i, 0, 0, 0, 0);
      }
      vertices = writeRibbon(c.points, c.length, row, vertices);
      row += 1;
    }
    const faults = frame.faultLines ?? [];
    faults.forEach((line, index) => {
      if (row >= MAX_ROWS) return;
      const falsified = line.severity === "falsified";
      const color = tones[falsified ? "danger" : "warn"];
      const curve = faultCurve(line, index);
      setTexel(row, 0, color[0], color[1], color[2], 0.7);
      setTexel(row, 1, color[0], color[1], color[2], 1);
      setTexel(row, 2, curve.length, 1, falsified ? KIND_FALSIFIED : KIND_CONTESTED, hashSeed(line.claim));
      setTexel(row, 3, 3.6, falsified ? 2.4 : 3, 0.5, 0);
      setTexel(row, 4, 0, -1, 1, 0);
      for (let i = 0; i < SPIKE_SLOTS; i += 1) setTexel(row, 5 + i, 0, 0, 0, 0);
      vertices = writeRibbon(curve.points, curve.length, row, vertices);
      row += 1;
    });

    if (!stage.beginHdr(bw, bh)) return false;
    if (row > 0) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, b.data);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ROW_TEXELS, row, gl.RGBA, gl.FLOAT, rowScratch.subarray(0, row * ROW_TEXELS * 4));
      gl.bindVertexArray(b.ribbonVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.ribbonVbo);
      gl.bufferData(gl.ARRAY_BUFFER, ribbonScratch.subarray(0, vertices * VERTEX_FLOATS), gl.STREAM_DRAW);
      gl.useProgram(ribbon.handle);
      ribbon
        .i1("uData", 0)
        .f4("uView", width, height, px, time)
        .f2("uOrigin", ox, oy)
        .f2("uLook", palette.dark ? 1 : 0, frame.still ? 0 : 1)
        .f3("uCore", tones.core)
        .f3("uCrest", tones.crest)
        .f3("uWake", tones.brand);
      gl.enable(gl.BLEND);
      // The brightest contribution wins, so a ribbon that folds over itself in a tight bend is not lit twice.
      gl.blendEquation(gl.MAX);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, vertices);
      gl.blendEquation(gl.FUNC_ADD);
      for (const c of dynamics.conduits.values()) {
        for (const spike of c.spikes) {
          if (spike.at < 0 || spike.at > c.length || spike.energy <= 0.02) continue;
          const x = (spike.reverse ? c.length - spike.at : spike.at) / c.length;
          const at = alongPolyline(c.points, x);
          const kept = x > 0.74 ? recombined(c.item.kind, c.phase) : 1;
          pushQuad(at.x, at.y, 13, 13, at.angle, HEAD, Math.min(1.3, spike.energy * kept) * c.fade, 0, tones.crest, 1);
        }
      }
      const heads = flushQuads(stage, b);
      if (heads > 0) {
        gl.useProgram(glyph.handle);
        glyph.f4("uView", width, height, px, time).f2("uOrigin", ox, oy).f3("uCore", tones.core);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, heads);
      }
    }

    // Matter in front of the light: the cards, and the bodies of gates and marks.
    const cards = frame.cards ?? [];
    for (const card of cards) pushQuad(card.x + card.w / 2, card.y + card.h / 2, card.w / 2, card.h / 2, 0, card.r ?? 9, 0, 0, [0, 0, 0], 1);
    const marks: Array<() => void> = [];
    for (const c of dynamics.conduits.values()) {
      const kind = c.item.kind ?? "data";
      const shown = c.fade * clamp01((c.grow - 0.5) * 6);
      if (shown <= 0.01) continue;
      const n = c.points.length / 2 - 1;
      const place = (t: number) => {
        const i = Math.max(0, Math.min(n - 1, Math.round(t * n)));
        const x0 = c.points[i * 2] as number;
        const y0 = c.points[i * 2 + 1] as number;
        const x1 = c.points[i * 2 + 2] as number;
        const y1 = c.points[i * 2 + 3] as number;
        return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, a: Math.atan2(y1 - y0, x1 - x0) };
      };
      if (c.item.abortedStale) {
        const p = place(0.5);
        pushQuad(p.x, p.y, 4.4, 4.4, 0, 4.4, 0, 0, [0, 0, 0], shown);
        marks.push(() => pushQuad(p.x, p.y, 7, 7, 0, 4, 0, 0, c.color, shown));
        continue;
      }
      if (c.item.gateAt !== undefined) {
        const p = place(c.item.gateAt);
        const travelled = c.length * c.item.gateAt;
        let flash = 0;
        for (const s of c.spikes) {
          const u = s.at - (s.reverse ? c.length - travelled : travelled);
          if (u > -4) flash += s.energy * Math.exp(-Math.max(0, u) / 20);
        }
        pushQuad(p.x, p.y, 2.9, 2.9, Math.PI / 4, 0.6, 0, 0, [0, 0, 0], shown * 0.92);
        marks.push(() => pushQuad(p.x, p.y, 12, 12, 0, 1, c.live, Math.min(1.4, flash), c.color, shown));
      }
      if (kind === "verify" && c.length > 34) {
        const p = place(0.88);
        marks.push(() => pushQuad(p.x, p.y, 6, 6, p.a, 2, c.live, 0, c.color, shown));
      } else if (kind === "repair") {
        const p = place(0.5);
        marks.push(() => pushQuad(p.x, p.y, 6, 6, p.a, 3, c.live, 0, c.color, shown));
      }
    }
    faults.forEach((line, index) => {
      const curve = faultCurve(line, index);
      const m = Math.floor(curve.points.length / 4);
      const x = curve.points[m * 2] as number;
      const y = curve.points[m * 2 + 1] as number;
      pushQuad(x, y, 3.1, 3.1, Math.PI / 4, 0.4, 0, 0, [0, 0, 0], 1);
      marks.push(() => pushQuad(x, y, 12, 12, 0, 5, 0, 0, tones[line.severity === "falsified" ? "danger" : "warn"], 1));
    });
    let count = flushQuads(stage, b);
    if (count > 0) {
      gl.useProgram(cut.handle);
      cut.f4("uView", width, height, px, time).f2("uOrigin", ox, oy);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    }

    for (const mark of marks) mark();
    for (const p of dynamics.ports.values()) {
      const half = 15;
      pushQuad(p.item.x, p.item.y, half, half, 0, 0, p.level, Math.min(1.4, p.charge), p.color, p.item.quiet ? 0.7 : 1);
    }
    if (frame.harborAlert) {
      const beat = frame.still ? 0.85 : 0.72 + 0.28 * Math.sin(time * 2.6);
      const inset = 9;
      const corners: ReadonlyArray<readonly [number, number, number]> = [
        [inset, inset, 0],
        [width - ox * 2 - inset, inset, Math.PI / 2],
        [width - ox * 2 - inset, height - oy * 2 - inset, Math.PI],
        [inset, height - oy * 2 - inset, -Math.PI / 2],
      ];
      for (const [x, y, a] of corners) pushQuad(x, y, 7, 7, a, 6, beat, 0, tones.danger, 1);
    }
    count = flushQuads(stage, b);
    if (count > 0) {
      gl.useProgram(glyph.handle);
      glyph.f4("uView", width, height, px, time).f2("uOrigin", ox, oy).f3("uCore", tones.core);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    }

    const conv = frame.convergence;
    const card = frame.convergenceCard;
    if (conv && card) {
      const unresolved = (conv.unresolvedContradictions ?? 0) > 0 || conv.passed === false || ((conv.fragmentationRiskScore ?? 0) > 0.35 && !conv.repaired);
      const color = tones[unresolved ? "warn" : conv.repaired ? "brand" : "ok"];
      const recall = conv.unsharedEvidenceRecall;
      pushQuad(card.x + card.w / 2, card.y + card.h / 2, card.w / 2 + 46, card.h / 2 + 46, 0, 0, 0, 0, color, 1);
      count = flushQuads(stage, b);
      gl.useProgram(converge.handle);
      converge
        .f4("uView", width, height, px, time)
        .f2("uOrigin", ox, oy)
        .f4("uCard", card.w / 2, card.h / 2, card.r ?? 12, frame.converging && !frame.still ? 1 : 0)
        .f4("uScore", clamp01(conv.score), clamp01(conv.verificationCoverage ?? conv.score), recall === undefined ? -1 : clamp01(recall), unresolved ? 1 : 0)
        .f3("uCore", tones.core)
        .f3("uVerified", tones.cyber)
        .f3("uRecall", tones[conv.repaired ? "ok" : (recall ?? 1) < 0.5 ? "warn" : "ion"]);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    }
    gl.disable(gl.BLEND);

    const nCards = Math.min(MAX_CARDS, cards.length);
    for (let i = 0; i < nCards; i += 1) {
      const c = cards[i] as FieldCard;
      cardScratch[i * 4] = c.x + ox;
      cardScratch[i * 4 + 1] = c.y + oy;
      cardScratch[i * 4 + 2] = c.x + c.w + ox;
      cardScratch[i * 4 + 3] = c.y + c.h + oy;
    }
    return stage.resolveHdr(bw, bh, {
      dark: palette.dark,
      dpr: 1 / px,
      cssW: width,
      cssH: height,
      exposure: palette.dark ? 1.2 : 1.45,
      bloom: palette.dark ? 0.28 : 0.2,
      cards: nCards > 0 ? cardScratch.subarray(0, nCards * 4) : null,
      lattice: frame.lattice ? { pitch: 18, radius: 0.62, rest: palette.dark ? 0.03 : 0.1, lit: 3.2, color: tones.cyber } : null,
    });
  });
}
