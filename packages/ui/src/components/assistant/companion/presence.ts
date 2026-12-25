import type { AvatarMood } from "./faces.js";

/**
 * What a companion does with itself. There is one mind per assistant and any number of bodies: the mind decides when it
 * blinks, where its thoughts wander and what has its attention, so every place it appears agrees; a body is one drawing
 * of it, with its own springs, because the pointer is to the left of one and to the right of another.
 *
 * Eyes jump and heads follow. A body asks for frames only while something in it moves: between a blink and the next
 * glance nothing is drawn, and a mind nobody is showing keeps no timer.
 *
 * Attention comes from things that happened: the pointer nearby, the line being typed on, a request that has just
 * arrived. Nothing here pretends that work is going on; `working` is the caller's word for it.
 */

export interface PresencePose {
  yaw: number;
  pitch: number;
  roll: number;
  heave: number;
  lean: number;
  gazeX: number;
  gazeY: number;
  open: number;
  light: number;
  activity: number;
}

const CLOSE_MS = 72;
const SHUT_MS = 34;
const OPEN_MS = 168;
export const BLINK_MS = CLOSE_MS + SHUT_MS + OPEN_MS;

/** How open an eye is `ms` after a blink began: down quickly, up more slowly. */
export function lidAt(ms: number): number {
  if (ms < 0 || ms >= BLINK_MS) return 1;
  if (ms < CLOSE_MS) {
    const t = ms / CLOSE_MS;
    return 1 - t * t * (3 - 2 * t);
  }
  if (ms < CLOSE_MS + SHUT_MS) return 0;
  const t = (ms - CLOSE_MS - SHUT_MS) / OPEN_MS;
  return 1 - (1 - t) ** 3;
}

function random(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Everything the bodies share at one moment. A mood is not among it: a thread and the sidebar can show one assistant in two. */
export interface Rhythm {
  /** 0 shut, 1 open. */
  readonly open: number;
  /** Where its eyes rest when nothing has its attention: −1..1 across and down. */
  readonly wander: Point;
  /** A place on the screen that has its attention, in client pixels. */
  readonly attention: Point | null;
  /** 0..1: how much it breathes. It holds its breath once nobody has touched anything for a while. */
  readonly breath: number;
}

const RESTS_AFTER_MS = 40_000;
const SETTLES_IN_MS = 6_000;

/** What its eyes are for just now: resting where they like, or reading along lines while it works. */
export type EyeWork = "rest" | "read" | "none";

interface Track {
  at: Point;
  next: number;
  line: number;
}

export class CompanionMind {
  private readonly rand: () => number;
  private readonly bodies = new Map<() => void, EyeWork>();
  private readonly tracks: Record<"rest" | "read", Track> = {
    rest: { at: { x: 0, y: 0 }, next: 0, line: 0 },
    read: { at: { x: -0.5, y: 0.1 }, next: 0, line: 0 },
  };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private blinkAt = -1e9;
  private nextBlink = 0;
  private attention: (Point & { until: number }) | null = null;
  private started = false;

  constructor(seed: number, private readonly clock: () => number = clockNow) {
    this.rand = random(seed);
  }

  private begin(now: number): void {
    this.started = true;
    this.nextBlink = now + 900 + this.rand() * 2600;
    this.tracks.rest.next = now + 700 + this.rand() * 1800;
    this.tracks.read.next = now + 200;
  }

  /** Something happened there, on the screen; it looks for a moment. */
  attend(x: number, y: number, ms: number): void {
    const now = this.clock();
    const jumped = !this.attention || Math.hypot(this.attention.x - x, this.attention.y - y) > 60;
    this.attention = { x, y, until: now + ms };
    if (jumped) this.notify();
    else this.arm(now);
  }

  /** Adds a body that wants to be woken for what this mind does of its own accord. */
  subscribe(wake: () => void, work: EyeWork = "rest"): () => void {
    this.bodies.set(wake, work);
    if (!this.started) this.begin(this.clock());
    this.arm(this.clock());
    return () => {
      this.bodies.delete(wake);
      if (this.bodies.size === 0 && this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }

  /** A body turned to something else: it is woken for that from now on. */
  engage(wake: () => void, work: EyeWork): void {
    if (!this.bodies.has(wake) || this.bodies.get(wake) === work) return;
    this.bodies.set(wake, work);
    if (work === "read") this.tracks.read.next = Math.min(this.tracks.read.next, this.clock() + 120);
    this.arm(this.clock());
  }

  private notify(): void {
    for (const wake of [...this.bodies.keys()]) wake();
    this.arm(this.clock());
  }

  /** One timer, for the next thing it will do that somebody is there to show. */
  private arm(now: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const works = new Set(this.bodies.values());
    works.delete("none");
    if (works.size === 0 || resting(now) >= 1) return;
    let next = Math.min(this.nextBlink, this.attention?.until ?? Number.POSITIVE_INFINITY);
    for (const work of works) next = Math.min(next, this.tracks[work as "rest" | "read"].next);
    this.timer = setTimeout(() => {
      this.timer = null;
      const at = this.clock();
      for (const work of works) this.at(at, work);
      this.notify();
    }, Math.max(16, next - now));
  }

  private glance(now: number, track: Track, reading: boolean): void {
    const r = this.rand;
    const from = track.at;
    if (reading) {
      // Short jumps along a line, then back to the start of the next.
      const x = from.x + 0.24 + r() * 0.2;
      const turn = x > 0.62;
      if (turn) track.line = (track.line + 1) % 5;
      track.at = turn ? { x: -0.52 + r() * 0.1, y: 0.1 + track.line * 0.075 } : { x, y: 0.1 + track.line * 0.075 + (r() - 0.5) * 0.03 };
      track.next = now + 210 + r() * 340 + (turn ? 160 : 0);
      return;
    }
    track.at = r() < 0.62 ? { x: (r() - 0.5) * 0.24, y: (r() - 0.5) * 0.16 } : { x: (r() - 0.5) * 1.5, y: -0.32 + r() * 0.66 };
    track.next = now + 1200 + r() * r() * 5200;
    // People blink when they look far to one side; so does it.
    if (Math.hypot(track.at.x - from.x, track.at.y - from.y) > 0.5 && r() < 0.4) this.nextBlink = Math.min(this.nextBlink, now + 20);
  }

  /** The shared state at `now`. Asking twice for one moment gives one answer. */
  at(now: number, work: EyeWork = "rest"): Rhythm {
    if (!this.started) this.begin(now);
    if (this.attention && now >= this.attention.until) this.attention = null;
    const track = this.tracks[work === "read" ? "read" : "rest"];
    if (work !== "none" && now >= track.next) this.glance(now, track, work === "read");
    if (now >= this.nextBlink) {
      this.blinkAt = now;
      const again = this.rand() < 0.15;
      this.nextBlink = now + (again ? BLINK_MS + 60 : 1500 - Math.log(1 - this.rand() * 0.96) * 3300);
    }
    return { open: lidAt(now - this.blinkAt), wander: track.at, attention: this.attention, breath: 1 - resting(now) };
  }
}

// ---------------------------------------------------------------- what everyone notices

const minds = new Map<string, CompanionMind>();
let lastTouch = -1e9;
let pointer: (Point & { at: number }) | null = null;
let listening = false;

function clockNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** 0 while somebody is there, rising to 1 once nothing has been touched for a while. */
function resting(now: number): number {
  const idle = now - lastTouch - RESTS_AFTER_MS;
  return Math.max(0, Math.min(1, idle / SETTLES_IN_MS));
}

function touch(): void {
  const now = clockNow();
  const asleep = resting(now) > 0;
  lastTouch = now;
  if (asleep) for (const mind of minds.values()) mind.attend(pointer?.x ?? innerWidth / 2, pointer?.y ?? innerHeight / 2, 700);
}

/** Where the text is being typed, near enough for a glance. */
function caretPoint(field: HTMLTextAreaElement | HTMLInputElement): Point {
  const box = field.getBoundingClientRect();
  const before = field.value.slice(0, field.selectionEnd ?? field.value.length);
  const column = before.length - (before.lastIndexOf("\n") + 1);
  const perLine = Math.max(8, box.width / 7.6);
  return { x: box.left + ((column % perLine) / perLine) * box.width, y: Math.min(box.bottom, box.top + 20 + field.offsetHeight * 0.5) };
}

function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  lastTouch = clockNow();
  const passive = { passive: true, capture: true } as const;
  window.addEventListener("pointermove", (event) => {
    pointer = { x: event.clientX, y: event.clientY, at: clockNow() };
    touch();
    for (const body of bodies) body.pointerMoved(pointer);
  }, passive);
  document.documentElement.addEventListener("pointerleave", () => {
    pointer = null;
  });
  window.addEventListener("keydown", touch, passive);
  window.addEventListener("input", (event) => {
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement) && !(field instanceof HTMLInputElement && field.type === "text")) return;
    touch();
    if (minds.size === 0) return;
    const at = caretPoint(field);
    for (const mind of minds.values()) mind.attend(at.x, at.y, 1700);
  }, passive);
}

/** The one mind of an assistant, however many times it is drawn. */
export function mindOf(key: string, seed: number): CompanionMind {
  let mind = minds.get(key);
  if (!mind) {
    mind = new CompanionMind(seed);
    minds.set(key, mind);
    if (minds.size > 40) minds.delete(minds.keys().next().value as string);
  }
  listen();
  return mind;
}

/** Something has just appeared on the screen that is worth a look: a request, a notice. */
export function drawAttention(element: Element | null, ms = 1600): void {
  if (!element || minds.size === 0) return;
  const box = element.getBoundingClientRect();
  if (box.width === 0) return;
  for (const mind of minds.values()) mind.attend(box.left + box.width / 2, box.top + Math.min(40, box.height / 2), ms);
}

// ---------------------------------------------------------------- a body

/** A damped spring that knows when it has arrived. */
class Spring {
  value: number;
  private speed = 0;
  constructor(private readonly response: number, private readonly damping: number, value = 0) {
    this.value = value;
  }
  /** Moves towards `to` for `dt` seconds; true while it is still on its way. */
  step(to: number, dt: number, rest: number): boolean {
    const w = (2 * Math.PI) / this.response;
    let left = dt;
    while (left > 0) {
      const h = Math.min(left, 0.008);
      this.speed += (w * w * (to - this.value) - 2 * this.damping * w * this.speed) * h;
      this.value += this.speed * h;
      left -= h;
    }
    if (Math.abs(to - this.value) < rest && Math.abs(this.speed) < rest * 8) {
      this.value = to;
      this.speed = 0;
      return false;
    }
    return true;
  }
  kick(speed: number): void {
    this.speed += speed;
  }
}

export interface BodyInput {
  readonly mood: AvatarMood;
  /** How far it can turn, 0..1. */
  readonly turn: number;
  /** Follows what is around it; off, it keeps to its own thoughts. */
  readonly looks: boolean;
  /** Large enough for its breathing to be seen. */
  readonly breathes: boolean;
  readonly voice: number;
  readonly mic: number;
}

const AHEAD: Point = { x: 0, y: 0 };
const DOWN: Point = { x: 0, y: 0.2 };

const workOf = (mood: AvatarMood): EyeWork => (mood === "asleep" ? "none" : mood === "working" ? "read" : "rest");

const bodies = new Set<CompanionBody>();
/** A small body only minds a pointer that comes near it; a large one watches the whole room. */
const NEAR_PX = 280;

const MOOD_LIGHT: Record<AvatarMood, number> = { idle: 1, working: 1.1, attention: 1.22, delight: 1.3, concern: 0.74, asleep: 0.12 };

export class CompanionBody {
  private readonly eyeX = new Spring(0.075, 1);
  private readonly eyeY = new Spring(0.075, 1);
  private readonly yaw = new Spring(0.46, 0.86);
  private readonly pitch = new Spring(0.46, 0.86);
  private readonly roll = new Spring(0.6, 0.8);
  private readonly heave = new Spring(0.7, 0.62);
  private readonly lean = new Spring(0.6, 0.9, 1);
  private readonly light = new Spring(0.34, 1, 1);
  private readonly busy = new Spring(0.9, 1);
  private readonly sound = new Spring(0.12, 1);
  private place: Point | null = null;
  private placedAt = -1e9;
  private last = 0;
  private mood: AvatarMood | null = null;
  private spin = 0.6;
  /** Until then it looks straight at you: how it meets a change of mood. */
  private facingUntil = 0;

  constructor(private readonly mind: CompanionMind, private readonly host: () => Element | null, private readonly large: boolean, private readonly wake: () => void) {}

  attach(): () => void {
    bodies.add(this);
    const off = this.mind.subscribe(this.wake, workOf(this.mood ?? "idle"));
    return () => {
      bodies.delete(this);
      off();
    };
  }

  private where(now: number): Point | null {
    if (now - this.placedAt > 450) {
      const box = this.host()?.getBoundingClientRect();
      this.place = box && box.width > 0 ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
      this.placedAt = now;
    }
    return this.place;
  }

  pointerMoved(at: Point): void {
    const place = this.where(clockNow());
    if (place && (this.large || Math.hypot(at.x - place.x, at.y - place.y) < NEAR_PX)) this.wake();
  }

  private target(rhythm: Rhythm, now: number, looks: boolean): Point {
    const place = looks ? this.where(now) : null;
    const seen = (at: Point): Point => {
      const dx = at.x - (place as Point).x;
      const dy = at.y - (place as Point).y;
      const d = Math.hypot(dx, dy) || 1;
      const reach = Math.min(1, d / 220);
      return { x: (dx / d) * reach, y: (dy / d) * reach };
    };
    if (place && pointer && now - pointer.at < 2600) {
      const d = Math.hypot(pointer.x - place.x, pointer.y - place.y);
      if (d < (this.large ? 1400 : NEAR_PX)) return seen(pointer);
    }
    if (place && rhythm.attention) return seen(rhythm.attention);
    // Waiting for your answer, it keeps its eyes nearer to you.
    return this.mood === "attention" ? { x: rhythm.wander.x * 0.4, y: rhythm.wander.y * 0.4 } : rhythm.wander;
  }

  /** The pose at `now`, and what still moves in it: nothing, only its breath, or more than that. */
  step(now: number, input: BodyInput): { pose: PresencePose; moving: "no" | "breathing" | "yes"; spin: number } {
    const first = this.last === 0;
    // The time it has rested is not time it has moved in.
    const dt = first ? 0 : Math.max(0, Math.min(0.1, (now - this.last) / 1000));
    this.last = now;
    const work = workOf(input.mood);
    if (input.mood !== this.mood) {
      const met = this.mood !== null;
      this.mind.engage(this.wake, work);
      // What wants you wants your eyes; anything else but work begins by looking up.
      this.facingUntil = !met || input.mood === "working" ? 0 : now + (input.mood === "attention" ? 2600 : 900);
      // A change of mood is felt in the body before it is read in the face.
      if (!met) {
        // It was in this mood before anybody looked.
      } else if (input.mood === "delight") {
        this.heave.kick(-34);
        this.pitch.kick(-1.1);
      } else if (input.mood === "attention") {
        this.heave.kick(-15);
      } else if (input.mood === "concern") {
        this.roll.kick(0.9);
      }
      this.mood = input.mood;
    }
    const rhythm = this.mind.at(now, work);
    const mood = input.mood;
    const look = mood === "asleep" ? DOWN : now < this.facingUntil ? AHEAD : this.target(rhythm, now, input.looks);
    const listening = Math.min(1, input.mic * 1.6);
    const gx = listening > 0.05 ? look.x * 0.4 : look.x;
    const gy = listening > 0.05 ? look.y * 0.4 : look.y;

    let moving = false;
    const run = (spring: Spring, to: number, rest: number): number => {
      if (first) {
        spring.value = to;
        return to;
      }
      if (spring.step(to, dt, rest)) moving = true;
      return spring.value;
    };

    const sound = run(this.sound, Math.max(input.voice, input.mic * 0.7), 0.004);
    const yaw = run(this.yaw, gx * 0.19 * input.turn, 0.0006);
    const pitch = run(this.pitch, (gy * 0.12 + (mood === "working" ? 0.035 : mood === "concern" ? 0.055 : mood === "asleep" ? 0.13 : 0) - sound * 0.05) * input.turn, 0.0006);
    const roll = run(this.roll, (mood === "concern" ? 0.085 : mood === "attention" ? 0.045 : 0) + gx * gy * 0.03, 0.0006);
    const lean = run(this.lean, 1 + (mood === "attention" ? 0.018 : 0) + listening * 0.03, 0.0006);
    const light = run(this.light, MOOD_LIGHT[mood] + sound * 0.5, 0.004);
    const busy = run(this.busy, mood === "working" ? 1 : 0, 0.004);

    // The eyes arrive first; as the head comes round they ease back towards the middle of their range.
    const carried = input.turn > 0 ? yaw / (0.19 * input.turn) : 0;
    const eyeX = run(this.eyeX, Math.max(-1, Math.min(1, gx * 1.25 - carried * 0.55)), 0.004);
    const eyeY = run(this.eyeY, Math.max(-1, Math.min(1, gy * 1.1)), 0.004);

    const t = now / 1000;
    const breathing = input.breathes && mood !== "asleep" ? rhythm.breath * (mood === "working" ? 0.8 : 1) : 0;
    const air = breathing * (Math.sin((t * 2 * Math.PI) / 4.3) * 0.62 + Math.sin((t * 2 * Math.PI) / 7.1 + 1.7) * 0.3);
    const heave = run(this.heave, (mood === "asleep" ? 1.6 : 0) - sound * 0.9, 0.01) + air;

    // Whatever turns in it winds up and winds down; it never jumps from one speed to another.
    this.spin += dt * (breathing * 0.15 + (input.breathes ? busy * 0.7 : 0) + sound * 0.5);

    if ((rhythm.open < 1 && mood !== "asleep") || (busy > 0.01 && input.breathes) || input.voice > 0.004 || input.mic > 0.004) moving = true;
    return {
      pose: { yaw, pitch: pitch + air * 0.0045, roll, heave, lean, gazeX: eyeX, gazeY: eyeY, open: mood === "asleep" ? 0 : rhythm.open, light, activity: busy },
      moving: moving ? "yes" : breathing > 0.001 ? "breathing" : "no",
      spin: this.spin,
    };
  }
}

/** The pose for somebody who would rather nothing moved: awake and facing you, or asleep. */
export function stillPose(mood: AvatarMood): PresencePose {
  return { yaw: 0, pitch: mood === "asleep" ? 0.1 : 0, roll: mood === "concern" ? 0.05 : 0, heave: 0, lean: 1, gazeX: 0, gazeY: 0, open: mood === "asleep" ? 0 : 1, light: MOOD_LIGHT[mood], activity: 0 };
}
