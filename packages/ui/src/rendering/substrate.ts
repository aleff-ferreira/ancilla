/**
 * The lattice behind the app as a medium. Its dots are the nodes of a damped wave: something that happens on the page
 * pushes the nodes near it, the push travels outward at a finite speed, two of them pass through each other, and the
 * edges take them in. At rest it is only the dots the stylesheet draws, and nothing is computed or held in memory.
 */

export const LATTICE_PITCH = 24;

export type SubstrateTone = "brand" | "cyber" | "ok" | "warn" | "danger";
export const SUBSTRATE_TONES: readonly SubstrateTone[] = ["brand", "cyber", "ok", "warn", "danger"];

/** Nodes a front crosses in a second. */
const SPEED = 25;
const DAMPING = 1.35;
/** Draws each node home. Without it a push would leave the whole sheet a little raised for good. */
const HOME = 11;
const STEP_S = 1 / 90;
const REST = 0.012;
/** Nodes along the border that swallow what reaches them. */
const SHORE = 4;

export class LatticeWave {
  readonly cols: number;
  readonly rows: number;
  /** Displacement of each node; what is drawn is its upper half. */
  readonly u: Float32Array;
  readonly tone: Uint8Array;
  private readonly v: Float32Array;
  private readonly shore: Float32Array;
  private readonly fronts: { x: number; y: number; r: number; tone: number }[] = [];
  private owed = 0;
  private still = true;

  constructor(width: number, height: number) {
    this.cols = Math.max(4, Math.floor(width / LATTICE_PITCH) + 1);
    this.rows = Math.max(4, Math.floor(height / LATTICE_PITCH) + 1);
    const n = this.cols * this.rows;
    this.u = new Float32Array(n);
    this.v = new Float32Array(n);
    this.tone = new Uint8Array(n);
    this.shore = new Float32Array(n);
    for (let j = 0; j < this.rows; j += 1) {
      for (let i = 0; i < this.cols; i += 1) {
        const inland = Math.min(i, j, this.cols - 1 - i, this.rows - 1 - j);
        const t = Math.max(0, 1 - inland / SHORE);
        this.shore[j * this.cols + i] = DAMPING + t * t * 26;
      }
    }
  }

  /** True once no node moves enough to be seen. */
  get quiet(): boolean {
    return this.still;
  }

  /** Pushes the nodes around a point, in css pixels of the surface. */
  excite(x: number, y: number, energy: number, tone: SubstrateTone): void {
    if (!(energy > 0)) return;
    const cx = x / LATTICE_PITCH;
    const cy = y / LATTICE_PITCH;
    const kind = SUBSTRATE_TONES.indexOf(tone);
    const reach = 4;
    for (let j = Math.max(1, Math.floor(cy - reach)); j <= Math.min(this.rows - 2, Math.ceil(cy + reach)); j += 1) {
      for (let i = Math.max(1, Math.floor(cx - reach)); i <= Math.min(this.cols - 2, Math.ceil(cx + reach)); i += 1) {
        const d2 = (i - cx) ** 2 + (j - cy) ** 2;
        const at = j * this.cols + i;
        this.v[at] = (this.v[at] as number) + energy * 58 * Math.exp(-d2 / 2.4);
        if (d2 < 9) this.tone[at] = kind;
      }
    }
    if (this.fronts.length >= 6) this.fronts.shift();
    this.fronts.push({ x: cx, y: cy, r: 0, tone: kind });
    this.still = false;
  }

  /** Advances by `dt` seconds in fixed steps, so a slow frame does not change how it moves. */
  step(dt: number): void {
    if (this.still) return;
    this.owed = Math.min(this.owed + dt, STEP_S * 6);
    const { cols, rows, u, v, shore } = this;
    const pull = SPEED * SPEED * STEP_S;
    while (this.owed >= STEP_S) {
      this.owed -= STEP_S;
      for (let j = 1; j < rows - 1; j += 1) {
        for (let i = 1, at = j * cols + 1; i < cols - 1; i += 1, at += 1) {
          const near = (u[at - 1] as number) + (u[at + 1] as number) + (u[at - cols] as number) + (u[at + cols] as number);
          const far = (u[at - cols - 1] as number) + (u[at - cols + 1] as number) + (u[at + cols - 1] as number) + (u[at + cols + 1] as number);
          // Nine points rather than five: a front on a coarse grid stays round.
          v[at] = (v[at] as number) + ((4 * near + far - 20 * (u[at] as number)) / 6) * pull - HOME * (u[at] as number) * STEP_S;
        }
      }
      let most = 0;
      for (let at = 0; at < u.length; at += 1) {
        const speed = (v[at] as number) * Math.exp(-(shore[at] as number) * STEP_S);
        v[at] = speed;
        const next = (u[at] as number) + speed * STEP_S;
        u[at] = next;
        const size = Math.abs(next) + Math.abs(speed) * 0.02;
        if (size > most) most = size;
      }
      for (let k = this.fronts.length - 1; k >= 0; k -= 1) {
        const front = this.fronts[k] as (typeof this.fronts)[number];
        front.r += SPEED * STEP_S;
        if (front.r > cols + rows) this.fronts.splice(k, 1);
      }
      if (most < REST) {
        u.fill(0);
        v.fill(0);
        this.fronts.length = 0;
        this.owed = 0;
        this.still = true;
        return;
      }
    }
    // A node takes the colour of the last front to pass it.
    for (const front of this.fronts) {
      const outer = front.r + 1.6;
      const inner = Math.max(0, front.r - 1.4);
      for (let j = Math.max(0, Math.floor(front.y - outer)); j <= Math.min(rows - 1, Math.ceil(front.y + outer)); j += 1) {
        for (let i = Math.max(0, Math.floor(front.x - outer)); i <= Math.min(cols - 1, Math.ceil(front.x + outer)); i += 1) {
          const d = Math.hypot(i - front.x, j - front.y);
          if (d <= outer && d >= inner) this.tone[j * cols + i] = front.tone;
        }
      }
    }
  }
}

// ---------------------------------------------------------------- what happens on the page

export interface Excitation {
  /** Client pixels. */
  readonly x: number;
  readonly y: number;
  readonly tone: SubstrateTone;
  /** 1 is a message sent; a touch is about a third of that. */
  readonly energy: number;
}

const listeners = new Set<(event: Excitation) => void>();

/** Something happened at this place on the screen. Nothing is drawn unless a lattice is there to carry it. */
export function exciteSubstrate(event: Excitation): void {
  for (const listener of [...listeners]) listener(event);
}

export function subscribeSubstrate(listener: (event: Excitation) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
