import { getRenderCapabilities } from "./capabilities.js";
import { getEffectsPreference, subscribeEffectsPreference } from "./effects.js";

export type QualityTier = "high" | "medium" | "low";
export type RenderQuality = QualityTier;

export interface RenderBudget {
  readonly dprScale: number;
  readonly quality: QualityTier;
  readonly frameMsEma: number;
  readonly budgetMs: number;
}

export interface RenderSurfaceOptions {
  readonly id?: string;
  readonly element?: Element | null;
  readonly priority?: number;
  readonly active?: boolean;
  readonly isActive?: boolean;
  readonly fpsCap?: number;
  readonly onFrame: (dt: number, now: number, budget: RenderBudget) => void;
}

export interface RenderTaskHandle {
  (): void;
  readonly id: string;
  readonly dispose: () => void;
  readonly setActive: (active: boolean) => void;
  readonly setFpsCap: (fpsCap: number | undefined) => void;
}

export interface RenderSchedulerMetrics {
  readonly running: boolean;
  readonly activeCount: number;
  readonly totalCount: number;
  readonly visibleCount: number;
  readonly frameMs: number;
  readonly fps: number;
  readonly dprScale: number;
  readonly quality: QualityTier;
  readonly pausedReason: "idle" | "hidden" | "reduced-motion" | null;
  readonly totalFrames: number;
  readonly droppedFrames: number;
  readonly idlePausedCount: number;
  readonly batchedGpuDraws: number;
  readonly vramBudgetBytes: number;
  /** True while a local model is working and drawing keeps out of its way. */
  readonly yielding: boolean;
}

interface RegisteredSurface {
  id: string;
  slot: number;
  element: Element | null;
  priority: number;
  active: boolean;
  visible: boolean;
  fpsCap: number | undefined;
  lastDrawMs: number;
  onFrame: (dt: number, now: number, budget: RenderBudget) => void;
}

/** The pace that is expected, and how late and how punctual a frame is at that pace. */
const FRAME_MS = 1000 / 60;
const SLOW_FRAME_THRESHOLD_MS = 18;
const SLOW_STREAK_LIMIT = 10;
const FAST_FRAME_THRESHOLD_MS = 17.2;
const FAST_STREAK_RECOVERY = 60;
/**
 * A level of quality that was won back is held once it has lasted this many frames. If it is lost before, the machine is not up
 * to it, and the next try takes twice as many punctual frames: otherwise the picture would change its sharpness every second.
 */
const HELD_FRAMES = 600;
const LONGEST_RECOVERY = 60 * 60;
/** A display's own pace is read from this many frames. Below 45 a second it looks no different from a machine that is slow. */
const PACE_FRAMES = 120;
const SLOWEST_DISPLAY_MS = 1000 / 45;
/** How long nothing must be drawn before a level of quality is given back untested. Each time that proves too much, it is longer. */
const REST_RECOVERY_MS = 30_000;
/** Longer than this is no frame but a pause: the machine slept, or the window was out of sight. */
const PAUSE_MS = 2_000;
/**
 * Frames that take this long at the lowest quality show no motion any more, they only stutter. After so many in a row everything
 * holds still, as with the Calm setting, and is tried again after a while, each time twice as long.
 */
const STANDSTILL_FRAME_MS = 50;
const STANDSTILL_STREAK = 20;
const STILL_MS = 30_000;
const LONGEST_STILL_MS = 30 * 60_000;
/** While nothing is drawn here, the stylesheet's own motion can still be too much. So a few frames are timed now and then. */
const FIRST_LOOK_MS = 2_000;
const LOOK_EVERY_MS = 15_000;
const LOOK_FRAMES = 6;
const MULTI_CANVAS_DPR_CLAMP_THRESHOLD = 12;
const MULTI_CANVAS_LOW_QUALITY_THRESHOLD = 24;
const MAX_VRAM_BUDGET_BYTES = 32 * 1024 * 1024;
const DPR_SCALES: readonly number[] = [2, 1.35, 1];
const QUALITY_BY_LEVEL: readonly QualityTier[] = ["high", "medium", "low"];
/** While a local model works, or the window is not the one in use, half the frames say the same thing. */
const YIELD_INTERVAL_MS = 31;
const YIELD_QUALITY_LEVEL = 1;

class RenderScheduler {
  private readonly surfaces = new Map<string, RegisteredSurface>();
  private readonly elementToIds = new Map<Element, Set<string>>();
  private observer: IntersectionObserver | null = null;
  private rafId: number | null = null;
  private nextId = 1;
  private lastTickMs = 0;
  private frameMsEma = 16.6;
  private slowStreak = 0;
  private fastStreak = 0;
  /** How many punctual frames in a row win back a level now, and for how many the last one has lasted if it is not held yet. */
  private recovery = FAST_STREAK_RECOVERY;
  private onTrial: number | null = null;
  private leftLowestMs = -Infinity;
  private crawlStreak = 0;
  private still = false;
  private stillMs = STILL_MS;
  private stillTimer: ReturnType<typeof setTimeout> | null = null;
  /** How many more frames in a row must pass quickly before the look is over. */
  private looking = 0;
  private lookTimer: ReturnType<typeof setTimeout> | null = null;
  private lookMs = FIRST_LOOK_MS;
  private readonly recentMs: number[] = [];
  private restTimer: ReturnType<typeof setTimeout> | null = null;
  private qualityLevel = 0; // 0: high (scale 2), 1: medium (scale 1.35), 2: low (scale 1.0)
  private totalFrames = 0;
  private droppedFrames = 0;
  private batchedGpuDraws = 0;
  private vramBudgetBytes = 0;
  private envBound = false;
  private reducedMotion = false;
  private hidden = false;
  private unfocused = false;
  private yielding = false;
  private lastDrawnMs = 0;
  /** True while surfaces draw: one that wakes or sleeps then must not start a second loop beside the one it is in. */
  private ticking = false;
  private stopEffects: (() => void) | null = null;

  private readonly qualityListeners = new Set<(quality: QualityTier) => void>();
  private toldQuality: QualityTier = "high";

  /** Calls back when what this machine can keep up with changes, so that what the stylesheet draws can follow. */
  subscribeQuality(listener: (quality: QualityTier) => void): () => void {
    this.qualityListeners.add(listener);
    listener(this.toldQuality);
    return () => this.qualityListeners.delete(listener);
  }

  /** How long ago the quality last had to be at its lowest, in ms: a machine that has caught up since may be slow all the same. */
  get sinceLowest(): number {
    return this.qualityLevel === DPR_SCALES.length - 1 ? 0 : performance.now() - this.leftLowestMs;
  }

  /** Gives a level of quality back, on trial until it has lasted. */
  private restoreLevel(): void {
    if (this.qualityLevel === DPR_SCALES.length - 1) this.leftLowestMs = performance.now();
    this.qualityLevel -= 1;
    this.onTrial = 0;
  }

  private tellQuality(): void {
    const quality = QUALITY_BY_LEVEL[this.qualityLevel] ?? "low";
    if (quality === this.toldQuality) return;
    this.toldQuality = quality;
    for (const listener of this.qualityListeners) listener(quality);
  }

  private readonly stillListeners = new Set<(still: boolean) => void>();

  /** Calls back when this machine cannot show motion at all, so that nothing is asked to move, and when it is tried again. */
  subscribeStill(listener: (still: boolean) => void): () => void {
    this.stillListeners.add(listener);
    listener(this.still);
    return () => this.stillListeners.delete(listener);
  }

  private tellStill(still: boolean): void {
    this.still = still;
    for (const listener of this.stillListeners) listener(still);
  }

  private holdStill(): void {
    this.onTrial = null;
    this.stillTimer = setTimeout(() => {
      this.onTrial = 0;
      this.looking = LOOK_FRAMES;
      this.tellStill(false);
    }, this.stillMs);
    (this.stillTimer as unknown as { unref?: () => void }).unref?.();
    this.stillMs = Math.min(this.stillMs * 2, LONGEST_STILL_MS);
    this.tellStill(true);
  }

  private readonly handleFocus = () => {
    this.unfocused = false;
  };

  private readonly handleBlur = () => {
    this.unfocused = true;
  };

  private readonly handleVisibility = () => {
    this.hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    this.syncLoop();
  };

  private readonly handleMotionChange = () => {
    this.reducedMotion = getRenderCapabilities().reducedMotion;
    this.syncLoop();
  };

  private ensureBound(): void {
    if (this.envBound || typeof window === "undefined") return;
    this.envBound = true;
    this.reducedMotion = getRenderCapabilities().reducedMotion;
    this.hidden = typeof document !== "undefined" && document.visibilityState === "hidden";

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.handleVisibility);
    }
    window.addEventListener?.("focus", this.handleFocus);
    window.addEventListener?.("blur", this.handleBlur);
    this.stopEffects = subscribeEffectsPreference(this.handleMotionChange);
    if (typeof window.matchMedia === "function") {
      try {
        const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
        if (typeof mq.addEventListener === "function") {
          mq.addEventListener("change", this.handleMotionChange);
        } else if (typeof mq.addListener === "function") {
          mq.addListener(this.handleMotionChange);
        }
      } catch {
        /* ignore */
      }
    }
    if (typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver(
        (entries) => {
          let changed = false;
          for (const entry of entries) {
            const ids = this.elementToIds.get(entry.target);
            if (!ids) continue;
            const visible = entry.isIntersecting || entry.intersectionRatio > 0;
            for (const id of ids) {
              const s = this.surfaces.get(id);
              if (s && s.visible !== visible) {
                s.visible = visible;
                changed = true;
              }
            }
          }
          if (changed) this.syncLoop();
        },
        { rootMargin: "64px" },
      );
    }
  }

  register(options: RenderSurfaceOptions): RenderTaskHandle {
    this.ensureBound();
    const slot = this.nextId++;
    const id = options.id ?? `surf_${slot}`;
    if (this.surfaces.has(id)) {
      this.unregister(id);
    }

    const element = options.element ?? null;
    const active = options.active ?? options.isActive ?? true;
    const fpsCap =
      typeof options.fpsCap === "number" && Number.isFinite(options.fpsCap) && options.fpsCap > 0
        ? options.fpsCap
        : undefined;
    const surface: RegisteredSurface = {
      id,
      slot,
      element,
      priority: options.priority ?? 0,
      active,
      visible: true,
      fpsCap,
      lastDrawMs: -1,
      onFrame: options.onFrame,
    };

    this.surfaces.set(id, surface);
    if (element) {
      let set = this.elementToIds.get(element);
      if (!set) {
        set = new Set();
        this.elementToIds.set(element, set);
        this.observer?.observe(element);
      }
      set.add(id);
    }

    this.syncLoop();

    const dispose = () => this.unregister(id);
    return Object.assign(dispose, {
      id,
      dispose,
      setActive: (next: boolean) => this.setActive(id, next),
      setFpsCap: (nextCap: number | undefined) => this.setFpsCap(id, nextCap),
    });
  }

  setActive(target: string | RenderTaskHandle, active: boolean): void {
    const id = typeof target === "string" ? target : target.id;
    const surface = this.surfaces.get(id);
    if (!surface || surface.active === active) return;
    surface.active = active;
    this.syncLoop();
  }

  setFpsCap(target: string | RenderTaskHandle, fpsCap: number | undefined): void {
    const id = typeof target === "string" ? target : target.id;
    const surface = this.surfaces.get(id);
    if (!surface) return;
    const normalized =
      typeof fpsCap === "number" && Number.isFinite(fpsCap) && fpsCap > 0 ? fpsCap : undefined;
    if (surface.fpsCap === normalized) return;
    surface.fpsCap = normalized;
  }

  /**
   * Steps aside for local inference: while `busy`, surfaces draw at half rate and no better than medium quality, so the
   * GPU's time goes to the model. Someone who asked for full effects keeps them.
   */
  setYielding(busy: boolean): void {
    this.yielding = busy;
  }

  recordGpuMetrics(batchedDrawsDelta: number, vramBytes?: number): void {
    if (Number.isFinite(batchedDrawsDelta) && batchedDrawsDelta > 0) {
      this.batchedGpuDraws += Math.round(batchedDrawsDelta);
    }
    if (vramBytes !== undefined && Number.isFinite(vramBytes)) {
      this.vramBudgetBytes = Math.max(0, Math.min(MAX_VRAM_BUDGET_BYTES, Math.round(vramBytes)));
    }
  }

  private unregister(id: string): void {
    const surface = this.surfaces.get(id);
    if (!surface) return;
    this.surfaces.delete(id);
    if (surface.element) {
      const set = this.elementToIds.get(surface.element);
      if (set) {
        set.delete(id);
        if (set.size === 0) {
          this.elementToIds.delete(surface.element);
          this.observer?.unobserve(surface.element);
        }
      }
    }
    this.syncLoop();
  }

  private runnableSurfaces(): RegisteredSurface[] {
    const out: RegisteredSurface[] = [];
    for (const s of this.surfaces.values()) {
      if (s.active && s.visible) out.push(s);
    }
    if (out.length > 1) {
      out.sort((a, b) => b.priority - a.priority);
    }
    return out;
  }

  private pausedReason(): "idle" | "hidden" | "reduced-motion" | null {
    if (this.reducedMotion) return "reduced-motion";
    if (this.hidden) return "hidden";
    if (this.looking > 0) return null;
    for (const s of this.surfaces.values()) {
      if (s.active && s.visible) return null;
    }
    return "idle";
  }

  private resolveEffectiveBudget(activeVisibleCount: number): RenderBudget {
    const full = getEffectsPreference() === "full";
    let effectiveLevel = full ? 0 : Math.max(this.qualityLevel, this.yielding ? YIELD_QUALITY_LEVEL : 0);
    let dprScale = DPR_SCALES[effectiveLevel] ?? 1;

    if (!full && activeVisibleCount > MULTI_CANVAS_DPR_CLAMP_THRESHOLD) {
      dprScale = Math.min(dprScale, 1);
      const minLevel = activeVisibleCount > MULTI_CANVAS_LOW_QUALITY_THRESHOLD ? 2 : 1;
      if (effectiveLevel < minLevel) {
        effectiveLevel = minLevel;
      }
    }

    return {
      dprScale,
      quality: QUALITY_BY_LEVEL[effectiveLevel] ?? "low",
      frameMsEma: this.frameMsEma,
      budgetMs: 16.6,
    };
  }

  private syncLoop(): void {
    // A tick that is under way sees to this when it ends.
    if (this.ticking || typeof window === "undefined" || typeof requestAnimationFrame !== "function") return;
    this.reducedMotion = getRenderCapabilities().reducedMotion;
    const reason = this.pausedReason();
    if (reason !== null) {
      if (this.rafId !== null) {
        if (typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(this.rafId);
        }
        this.rafId = null;
      }
      this.rest();
      return;
    }
    if (this.rafId === null) {
      // The wait for the first frame says nothing about the pace, and lateness does not add up across a rest.
      this.lastTickMs = 0;
      this.slowStreak = 0;
      this.crawlStreak = 0;
      this.rafId = requestAnimationFrame(this.tick);
    }
  }

  /**
   * Nothing is drawn now, so no frame can show that the machine keeps up again: it is taken on trust, a level at a time. The
   * stylesheet may move more with it, so a look follows soon.
   */
  private rest(): void {
    this.lookLater();
    if (this.still || this.qualityLevel === 0 || this.restTimer !== null) return;
    this.restTimer = setTimeout(() => {
      this.restTimer = null;
      this.restoreLevel();
      this.tellQuality();
      if (this.lookTimer !== null) clearTimeout(this.lookTimer);
      this.lookTimer = null;
      this.lookMs = FIRST_LOOK_MS;
      this.rest();
    }, REST_RECOVERY_MS * (this.recovery / FAST_STREAK_RECOVERY));
    (this.restTimer as unknown as { unref?: () => void }).unref?.();
  }

  private lookLater(): void {
    if (this.lookTimer !== null || this.pausedReason() !== "idle" || getEffectsPreference() !== "auto") return;
    this.lookTimer = setTimeout(() => {
      this.lookTimer = null;
      this.looking = LOOK_FRAMES;
      this.syncLoop();
    }, this.lookMs);
    (this.lookTimer as unknown as { unref?: () => void }).unref?.();
    this.lookMs = LOOK_EVERY_MS;
  }

  private stopResting(): void {
    if (this.restTimer !== null) clearTimeout(this.restTimer);
    this.restTimer = null;
  }

  /** How much more time than a sixtieth of a second this display itself takes for a frame: its quickest frames tell. */
  private displayStretch(frameMs: number): number {
    this.recentMs.push(frameMs);
    if (this.recentMs.length > PACE_FRAMES) this.recentMs.shift();
    // Whatever the display, this frame is punctual.
    if (frameMs < FAST_FRAME_THRESHOLD_MS) return 1;
    const own = [...this.recentMs].sort((a, b) => a - b)[Math.floor(this.recentMs.length / 10)] as number;
    return own > FRAME_MS && own <= SLOWEST_DISPLAY_MS ? own / FRAME_MS : 1;
  }

  private readonly tick = (now: number) => {
    this.rafId = null;
    if (this.pausedReason() !== null) {
      this.rest();
      return;
    }

    const rawDt = this.lastTickMs > 0 ? now - this.lastTickMs : 0;
    this.lastTickMs = now;
    const clampedDt = Math.max(0.5, Math.min(50, rawDt));

    if (rawDt > 0 && rawDt < PAUSE_MS) {
      this.frameMsEma = this.frameMsEma * 0.85 + rawDt * 0.15;
      const stretch = this.displayStretch(rawDt);
      if (this.onTrial !== null && (this.onTrial += 1) >= HELD_FRAMES) {
        this.onTrial = null;
        this.recovery = FAST_STREAK_RECOVERY;
        this.stillMs = STILL_MS;
      }
      // A very long frame counts for several, or the slowest machines would be the last to be helped.
      const weight = Math.max(1, Math.min(4, Math.floor(rawDt / 40)));
      const late = rawDt > SLOW_FRAME_THRESHOLD_MS * stretch;
      const crawls = rawDt > STANDSTILL_FRAME_MS;
      const lowest = this.qualityLevel === DPR_SCALES.length - 1;
      this.crawlStreak = crawls && lowest ? this.crawlStreak + weight : 0;
      // A look goes on for as long as what it sees may still lead to something.
      if (this.looking > 0) this.looking = crawls || (late && !lowest) ? LOOK_FRAMES : this.looking - 1;
      if (late) {
        this.droppedFrames += 1;
        this.slowStreak += weight;
        this.fastStreak = 0;
        if (this.slowStreak >= SLOW_STREAK_LIMIT && !lowest) {
          this.qualityLevel += 1;
          this.slowStreak = 0;
          if (this.onTrial !== null) this.recovery = Math.min(this.recovery * 2, LONGEST_RECOVERY);
          this.onTrial = null;
          // A wait that has begun before knows nothing of this.
          this.stopResting();
        }
      } else {
        this.slowStreak = 0;
        if (rawDt < FAST_FRAME_THRESHOLD_MS * stretch && this.qualityLevel > 0) {
          this.fastStreak += 1;
          if (this.fastStreak >= this.recovery) {
            this.restoreLevel();
            this.fastStreak = 0;
          }
        } else {
          this.fastStreak = 0;
        }
      }
      this.tellQuality();
      if (this.crawlStreak >= STANDSTILL_STREAK && !this.still && getEffectsPreference() === "auto") this.holdStill();
    }

    if ((this.yielding || this.unfocused) && getEffectsPreference() !== "full" && now - this.lastDrawnMs < YIELD_INTERVAL_MS) {
      this.rafId = requestAnimationFrame(this.tick);
      return;
    }
    const sinceDrawn = this.lastDrawnMs > 0 ? now - this.lastDrawnMs : rawDt;
    this.lastDrawnMs = now;

    const runnable = this.runnableSurfaces();
    if (runnable.length > 0) this.stopResting();
    const budget = this.resolveEffectiveBudget(runnable.length);

    let throttledCount = 0;
    for (const s of runnable) {
      if (s.fpsCap !== undefined && s.fpsCap <= 30) throttledCount += 1;
    }

    this.totalFrames += 1;
    this.ticking = true;
    for (const surface of runnable) {
      let surfaceDt = Math.max(clampedDt, Math.min(50, sinceDrawn));
      if (surface.fpsCap !== undefined) {
        const minIntervalMs = (1000 / surface.fpsCap) * 0.92;
        if (surface.lastDrawMs >= 0) {
          const sinceLast = now - surface.lastDrawMs;
          if (sinceLast < minIntervalMs) continue;
          surfaceDt = Math.max(0.5, Math.min(100, sinceLast));
          surface.lastDrawMs = now;
        } else {
          if (throttledCount > 1 && surface.fpsCap <= 30) {
            const stride = Math.max(2, Math.min(4, Math.round(60 / surface.fpsCap)));
            surface.lastDrawMs = now - (surface.slot % stride) * 16.6;
          } else {
            surface.lastDrawMs = now;
          }
        }
      } else {
        surface.lastDrawMs = now;
      }

      try {
        surface.onFrame(surfaceDt, now, budget);
      } catch {
        /* isolate individual surface draw errors so sibling animations stay healthy */
      }
    }
    this.ticking = false;

    if (this.pausedReason() === null) {
      this.rafId = requestAnimationFrame(this.tick);
    } else {
      this.rest();
    }
  };

  getMetrics(): RenderSchedulerMetrics {
    let activeCount = 0;
    let visibleCount = 0;
    let activeVisibleCount = 0;
    for (const s of this.surfaces.values()) {
      if (s.active) activeCount += 1;
      if (s.visible) visibleCount += 1;
      if (s.active && s.visible) activeVisibleCount += 1;
    }
    const pausedReason = this.pausedReason();
    const idlePausedCount =
      pausedReason === "hidden" || pausedReason === "reduced-motion"
        ? this.surfaces.size
        : Math.max(0, this.surfaces.size - activeVisibleCount);
    const budget = this.resolveEffectiveBudget(activeVisibleCount);
    const fps = this.frameMsEma > 0.1 ? Math.min(240, Math.round(1000 / this.frameMsEma)) : 60;
    return {
      running: this.rafId !== null,
      activeCount,
      totalCount: this.surfaces.size,
      visibleCount,
      frameMs: Number(this.frameMsEma.toFixed(2)),
      fps,
      dprScale: budget.dprScale,
      quality: budget.quality,
      pausedReason,
      totalFrames: this.totalFrames,
      droppedFrames: this.droppedFrames,
      idlePausedCount,
      batchedGpuDraws: this.batchedGpuDraws,
      vramBudgetBytes: this.vramBudgetBytes,
      yielding: this.yielding,
    };
  }

  dispose(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.stopResting();
    if (this.stillTimer !== null) clearTimeout(this.stillTimer);
    if (this.lookTimer !== null) clearTimeout(this.lookTimer);
    this.observer?.disconnect();
    this.observer = null;
    this.surfaces.clear();
    this.elementToIds.clear();
    this.stopEffects?.();
    this.stopEffects = null;
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.handleVisibility);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener?.("focus", this.handleFocus);
      window.removeEventListener?.("blur", this.handleBlur);
    }
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      try {
        const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
        if (typeof mq.removeEventListener === "function") {
          mq.removeEventListener("change", this.handleMotionChange);
        } else if (typeof mq.removeListener === "function") {
          mq.removeListener(this.handleMotionChange);
        }
      } catch {
        /* ignore */
      }
    }
    this.envBound = false;
  }
}

export const renderScheduler = new RenderScheduler();
export { RenderScheduler };
