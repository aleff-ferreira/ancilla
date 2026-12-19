import { getRenderCapabilities } from "./capabilities.js";

export type QualityTier = "high" | "medium" | "low";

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
  readonly onFrame: (dt: number, now: number, budget: RenderBudget) => void;
}

export interface RenderTaskHandle {
  (): void;
  readonly id: string;
  readonly dispose: () => void;
  readonly setActive: (active: boolean) => void;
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
}

interface RegisteredSurface {
  id: string;
  element: Element | null;
  priority: number;
  active: boolean;
  visible: boolean;
  onFrame: (dt: number, now: number, budget: RenderBudget) => void;
}

const SLOW_FRAME_THRESHOLD_MS = 18;
const SLOW_STREAK_LIMIT = 10;
const FAST_FRAME_THRESHOLD_MS = 12.5;
const FAST_STREAK_RECOVERY = 120;
const DPR_SCALES: readonly number[] = [2, 1.35, 1];
const QUALITY_BY_LEVEL: readonly QualityTier[] = ["high", "medium", "low"];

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
  private qualityLevel = 0; // 0: high (scale 2), 1: medium (scale 1.35), 2: low (scale 1.0)
  private totalFrames = 0;
  private envBound = false;
  private reducedMotion = false;
  private hidden = false;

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

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.handleVisibility);
    }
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
    const id = options.id ?? `surf_${this.nextId++}`;
    if (this.surfaces.has(id)) {
      this.unregister(id);
    }

    const element = options.element ?? null;
    const active = options.active ?? options.isActive ?? true;
    const surface: RegisteredSurface = {
      id,
      element,
      priority: options.priority ?? 0,
      active,
      visible: true,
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
    });
  }

  setActive(target: string | RenderTaskHandle, active: boolean): void {
    const id = typeof target === "string" ? target : target.id;
    const surface = this.surfaces.get(id);
    if (!surface || surface.active === active) return;
    surface.active = active;
    this.syncLoop();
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
    for (const s of this.surfaces.values()) {
      if (s.active && s.visible) return null;
    }
    return "idle";
  }

  private syncLoop(): void {
    if (typeof window === "undefined" || typeof requestAnimationFrame !== "function") return;
    this.reducedMotion = getRenderCapabilities().reducedMotion;
    const reason = this.pausedReason();
    if (reason !== null) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this.lastTickMs = 0;
      return;
    }
    if (this.rafId === null) {
      this.lastTickMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      this.rafId = requestAnimationFrame(this.tick);
    }
  }

  private readonly tick = (now: number) => {
    this.rafId = null;
    if (this.pausedReason() !== null) {
      this.lastTickMs = 0;
      return;
    }

    const rawDt = this.lastTickMs > 0 ? now - this.lastTickMs : 16.6;
    this.lastTickMs = now;
    const clampedDt = Math.max(0.5, Math.min(50, rawDt));

    if (rawDt > 0 && rawDt < 120) {
      this.frameMsEma = this.frameMsEma * 0.85 + rawDt * 0.15;
      if (rawDt > SLOW_FRAME_THRESHOLD_MS) {
        this.slowStreak += 1;
        this.fastStreak = 0;
        if (this.slowStreak >= SLOW_STREAK_LIMIT && this.qualityLevel < DPR_SCALES.length - 1) {
          this.qualityLevel += 1;
          this.slowStreak = 0;
        }
      } else {
        this.slowStreak = 0;
        if (rawDt < FAST_FRAME_THRESHOLD_MS && this.qualityLevel > 0) {
          this.fastStreak += 1;
          if (this.fastStreak >= FAST_STREAK_RECOVERY) {
            this.qualityLevel -= 1;
            this.fastStreak = 0;
          }
        } else {
          this.fastStreak = 0;
        }
      }
    }

    const budget: RenderBudget = {
      dprScale: DPR_SCALES[this.qualityLevel] ?? 1,
      quality: QUALITY_BY_LEVEL[this.qualityLevel] ?? "low",
      frameMsEma: this.frameMsEma,
      budgetMs: 16.6,
    };

    const runnable = this.runnableSurfaces();
    this.totalFrames += 1;
    for (const surface of runnable) {
      try {
        surface.onFrame(clampedDt, now, budget);
      } catch {
        /* isolate individual surface draw errors so sibling animations stay healthy */
      }
    }

    if (this.pausedReason() === null) {
      this.rafId = requestAnimationFrame(this.tick);
    } else {
      this.lastTickMs = 0;
    }
  };

  getMetrics(): RenderSchedulerMetrics {
    let activeCount = 0;
    let visibleCount = 0;
    for (const s of this.surfaces.values()) {
      if (s.active) activeCount += 1;
      if (s.visible) visibleCount += 1;
    }
    const fps = this.frameMsEma > 0.1 ? Math.min(240, Math.round(1000 / this.frameMsEma)) : 60;
    return {
      running: this.rafId !== null,
      activeCount,
      totalCount: this.surfaces.size,
      visibleCount,
      frameMs: Number(this.frameMsEma.toFixed(2)),
      fps,
      dprScale: DPR_SCALES[this.qualityLevel] ?? 1,
      quality: QUALITY_BY_LEVEL[this.qualityLevel] ?? "low",
      pausedReason: this.pausedReason(),
      totalFrames: this.totalFrames,
    };
  }

  dispose(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.observer?.disconnect();
    this.observer = null;
    this.surfaces.clear();
    this.elementToIds.clear();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.handleVisibility);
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
