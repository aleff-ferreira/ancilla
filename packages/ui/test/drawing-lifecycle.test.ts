import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { StrictMode, act, createElement, createRef, type ReactElement } from "react";
import { localInferenceBusy } from "../src/app/LightGovernor.js";
import type { AvatarSpec } from "../src/components/assistant/companion/faces.js";
import { CompanionBody, CompanionMind } from "../src/components/assistant/companion/presence.js";
import { AncillaController } from "../src/model/controller.js";
import { defaultPrefs, initialState } from "../src/model/store.js";
import { getRenderCapabilities, setPageZoom } from "../src/rendering/capabilities.js";
import { setEffectsPreference } from "../src/rendering/effects.js";
import { PhotonStage } from "../src/rendering/photon/stage.js";
import { ProceduralCanvas, type ProceduralCanvasFrame } from "../src/rendering/ProceduralCanvas.js";
import { RenderScheduler, renderScheduler } from "../src/rendering/scheduler.js";
import { SubstrateField } from "../src/rendering/SubstrateField.js";
import { exciteSubstrate } from "../src/rendering/substrate.js";
import { SynapticField, type SynapticFieldHandle, type SynapticFieldModel } from "../src/rendering/SynapticField.js";

// ---------------------------------------------------------------- a page as small as React lets it be

/** The time and the frames move only when a test moves them, and a canvas remembers whether something is on it. */
const page = { now: 1_000, frames: new Map<number, (at: number) => void>(), asked: 0, resized: new Set<() => void>(), themed: new Set<() => void>() };
const gpu = { compiled: true, links: true, refused: false, contexts: [] as { lost: boolean; canvas: El }[] };

class El {
  nodeType = 1;
  parentNode: El | null = null;
  readonly children: El[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, unknown> = { setProperty: (name: string, value: string) => void (this.style[name] = value) };
  readonly heard = new Map<string, Set<(event: unknown) => void>>();
  box = { left: 0, top: 0, width: 0, height: 0 };
  offsetWidth = 0;
  offsetHeight = 0;
  scrollLeft = 0;
  scrollTop = 0;
  /** What a canvas shows: nothing, a picture of its own, or one copied from the stage. */
  shows: "nothing" | "plain" | "stage" = "nothing";
  /** The browser has taken the canvas away. */
  lost = false;
  drawings = 0;
  private size = { width: 300, height: 150 };
  private readonly contexts = new Map<string, unknown>();
  constructor(readonly tagName: string, readonly namespaceURI = "http://www.w3.org/1999/xhtml") {}
  get nodeName() { return this.tagName; }
  get ownerDocument() { return document; }
  get clientWidth() { return this.offsetWidth; }
  get clientHeight() { return this.offsetHeight; }
  get parentElement() { return this.parentNode; }
  get width() { return this.size.width; }
  set width(value: number) { this.size.width = value; this.shows = "nothing"; }
  get height() { return this.size.height; }
  set height(value: number) { this.size.height = value; this.shows = "nothing"; }
  appendChild(child: El) { child.parentNode = this; this.children.push(child); return child; }
  append(child: El) { this.appendChild(child); }
  insertBefore(child: El, before: El) { child.parentNode = this; this.children.splice(this.children.indexOf(before), 0, child); }
  removeChild(child: El) { this.children.splice(this.children.indexOf(child), 1); }
  remove() { this.parentNode?.removeChild(this); }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); }
  setAttributeNS(_: string, name: string, value: string) { this.setAttribute(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  addEventListener(type: string, heard: (event: unknown) => void) { this.heard.set(type, (this.heard.get(type) ?? new Set()).add(heard)); }
  removeEventListener(type: string, heard: (event: unknown) => void) { this.heard.get(type)?.delete(heard); }
  tell(type: string, event: object = {}) { for (const heard of [...(this.heard.get(type) ?? [])]) heard({ preventDefault() {}, ...event }); }
  getBoundingClientRect() { return this.box; }
  closest() { return null; }
  contains() { return true; }
  all(tag: string): El[] { return [...this.children.filter((c) => c.tagName === tag), ...this.children.flatMap((c) => c.all(tag))]; }
  getContext(kind: string) {
    if (kind !== "2d" && gpu.refused) return null;
    if (!this.contexts.has(kind)) this.contexts.set(kind, kind === "2d" ? paper(this) : card(this));
    return this.contexts.get(kind);
  }
}

function paper(canvas: El): unknown {
  const draws = (shows: El["shows"]) => { if (!canvas.lost) canvas.shows = shows; canvas.drawings += 1; };
  const own: Record<string, unknown> = {
    canvas,
    isContextLost: () => canvas.lost,
    clearRect: () => { canvas.shows = "nothing"; },
    drawImage: (from: El) => draws(gpu.contexts.some((c) => c.canvas === from) ? "stage" : "plain"),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  const gradient = { addColorStop() {} };
  return new Proxy(own, { get: (_, key: string) => own[key] ?? (/^(stroke|fill)(Rect)?$/.test(key) ? () => draws("plain") : () => gradient), set: () => true });
}

function card(canvas: El): unknown {
  const context = { lost: false, canvas };
  gpu.contexts.push(context);
  const answers: Record<string, (...args: never[]) => unknown> = {
    isContextLost: () => context.lost,
    getParameter: () => "NVIDIA GeForce RTX 4090",
    getExtension: (name: string) => (name === "KHR_parallel_shader_compile" ? { COMPLETION_STATUS_KHR: "ready" } : name === "EXT_color_buffer_float" ? {} : null),
    getProgramParameter: (_: unknown, what: unknown) => (what === "ready" ? gpu.compiled : gpu.links && !context.lost),
    checkFramebufferStatus: () => 1,
  };
  return new Proxy({}, { get: (_, key: string) => answers[key] ?? (/^[A-Z][A-Z0-9_]*$/.test(key) ? 1 : () => ({})) });
}

const loseContexts = () => {
  for (const context of gpu.contexts.filter((c) => !c.lost)) {
    context.lost = true;
    context.canvas.tell("webglcontextlost");
  }
};
/** What Chromium does when its GPU process ends: every context is lost and every canvas taken away, then given back empty. */
const takeCanvases = () => act(async () => {
  loseContexts();
  const canvases = body.all("canvas");
  for (const canvas of canvases) Object.assign(canvas, { lost: true, shows: "nothing" });
  for (const canvas of canvases) canvas.tell("contextlost");
});
const returnCanvases = () => act(async () => {
  const canvases = body.all("canvas");
  for (const canvas of canvases) canvas.lost = false;
  for (const canvas of canvases) canvas.tell("contextrestored");
});
const endGpuProcess = async () => { await takeCanvases(); await returnCanvases(); };

const root = new El("html");
const body = new El("body");
root.appendChild(body);
const windowEvents = new El("window");
/** An observer of sizes or attributes that reports when a test runs what is in `set`. */
const watcher = (set: Set<() => void>) => class {
  private at: El | null = null;
  private readonly report: () => void;
  constructor(run: (entries: unknown[]) => void) { this.report = () => run([{ contentRect: this.at?.box }]); }
  observe(at: El) { this.at = at; set.add(this.report); }
  disconnect() { set.delete(this.report); }
};
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: { devicePixelRatio: 2, addEventListener: windowEvents.addEventListener.bind(windowEvents), removeEventListener: windowEvents.removeEventListener.bind(windowEvents), matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), HTMLIFrameElement: class {}, clearTimeout, dispatchEvent() {} },
  document: { nodeType: 9, documentElement: root, body, activeElement: body, visibilityState: "visible", hasFocus: () => true, addEventListener() {}, removeEventListener() {}, createElement: (tag: string) => new El(tag), createElementNS: (ns: string, tag: string) => new El(tag, ns), createTextNode: () => new El("#text") },
  HTMLElement: El,
  HTMLTextAreaElement: class {},
  HTMLInputElement: class {},
  Image: class { decode() { return Promise.resolve(); } },
  ResizeObserver: watcher(page.resized),
  MutationObserver: watcher(page.themed),
  innerWidth: 1440,
  innerHeight: 900,
  requestAnimationFrame: (run: (at: number) => void) => (page.frames.set((page.asked += 1), run), page.asked),
  cancelAnimationFrame: (id: number) => page.frames.delete(id),
});
performance.now = () => page.now;
mock.timers.enable({ apis: ["setTimeout"] });
const { createRoot } = await import("react-dom/client");
const { Avatar } = await import("../src/components/assistant/companion/Avatar.js");
const { AncillaApp } = await import("../src/app/AncillaApp.js");

/** Lets time pass a frame at a time, timers included. Whatever React and the maps still have to do is done after each. */
async function frames(count: number, ms = 1000 / 60, after?: () => void): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      page.now += ms;
      mock.timers.tick(Math.round(ms));
      const due = [...page.frames.values()];
      page.frames.clear();
      for (const run of due) run(page.now);
    });
    after?.();
  }
}
/** Lets time pass in which nothing draws. The few frames that are asked for to look at the pace come on time. */
const rest = async (ms: number) => {
  for (let left = ms; left > 0; ) {
    const step = Math.min(left, page.frames.size > 0 ? 1000 / 60 : 500);
    await frames(1, step);
    left -= step;
  }
};
/** How many surfaces want to draw. */
const drawing = () => renderScheduler.getMetrics().activeCount;
const prefer = (effects: "auto" | "calm") => act(async () => setEffectsPreference(effects));

const mounted: (() => Promise<void>)[] = [];
/** In strict mode, where every effect runs, is undone and runs again. */
async function show(element: ReactElement): Promise<El> {
  const host = body.appendChild(new El("div"));
  const tree = createRoot(host as unknown as Element);
  mounted.push(async () => { await act(async () => tree.unmount()); host.remove(); });
  await act(async () => tree.render(createElement(StrictMode, null, element)));
  return host;
}
const canvasOf = (host: El): El => host.all("canvas")[0] as El;
const resize = async (canvas: El, width: number, height: number) => { canvas.box = { ...canvas.box, width, height }; await act(async () => { for (const run of [...page.resized]) run(); }); };
const turnTheme = async (theme: string) => { root.setAttribute("data-theme", theme); await act(async () => { for (const run of [...page.themed]) run(); }); };

afterEach(async () => {
  for (const unmount of mounted.splice(0)) await unmount();
  Object.assign(gpu, { compiled: true, links: true, refused: false });
  await prefer("auto");
  // Rest gives back what late frames took, and holding it makes up for lost tries, so that every test starts alike.
  await rest(60_000);
  const surface = renderScheduler.register({ onFrame() {} });
  await frames(620);
  surface.dispose();
});

const WIRED: SynapticFieldModel = { conduits: [{ id: "a", from: { x: 0, y: 10 }, to: { x: 100, y: 10 }, tone: "brand", level: 0.4 }] };
/** Two agents disagree, so with motion the field never rests. */
const CONTESTED: SynapticFieldModel = { ...WIRED, live: true, faultLines: [{ claim: "one", from: { x: 0, y: 10 }, to: { x: 60, y: 40 }, severity: "contested" }] };
const HALO: AvatarSpec = { form: "halo", hue: 232, glow: 60, detail: 1, seed: 7 };
const VESPER: AvatarSpec = { ...HALO, look: { kind: "companion", id: "vesper" } };
/** The flat picture of an avatar: a companion's art, or a sigil's drawing. */
const flat = (host: El) => host.all("image").length > 0 || (host.all("g").length > 0 && host.all("defs").length > 0 && !host.all("g").some((g) => g.getAttribute("class")?.includes("opacity-0")));

// ---------------------------------------------------------------- surfaces

describe("A surface that draws", () => {
  const field = async (model = WIRED) => {
    const handle = createRef<SynapticFieldHandle>();
    const canvas = canvasOf(await show(createElement(SynapticField, { ref: handle })));
    await resize(canvas, 200, 60);
    await act(async () => handle.current?.sync(model));
    return { canvas, handle };
  };

  it("shows its picture at every width while it is being resized", async () => {
    const { canvas } = await field();
    await frames(120);
    assert.equal(drawing(), 0, "it is at rest");
    for (let width = 199; width > 180; width -= 1) {
      page.now += 8;
      await resize(canvas, width, 60);
      assert.deepEqual([canvas.width, canvas.shows], [width * 2, "stage"]);
      await frames(1, 8, () => assert.equal(canvas.shows, "stage"));
    }
  });

  it("is drawn again when the browser gives its canvas back empty, moving or not", async () => {
    for (const effects of ["auto", "calm"] as const) {
      await prefer(effects);
      const { canvas } = await field();
      await frames(120);
      await endGpuProcess();
      await frames(60);
      assert.equal(canvas.shows, "stage", effects);
      assert.equal(drawing(), 0, "and it rests again");
    }
  });

  it("gets the lit picture without motion too, as soon as the shaders are there, and then asks no more", async () => {
    await prefer("calm");
    await endGpuProcess();
    gpu.compiled = false;
    const { canvas } = await field(CONTESTED);
    await frames(40);
    assert.equal(canvas.shows, "plain");
    gpu.compiled = true;
    await frames(40);
    assert.equal(canvas.shows, "stage");
    const drawings = canvas.drawings;
    await frames(40);
    assert.equal(canvas.drawings, drawings);
  });

  it("follows the theme from its rest", async () => {
    for (const effects of ["auto", "calm"] as const) {
      await prefer(effects);
      const canvases = [(await field()).canvas, canvasOf(await show(createElement(Avatar, { spec: VESPER, size: 36 })))];
      await frames(30);
      await rest(60_000);
      await frames(60);
      assert.equal(drawing(), 0, "nobody has touched anything for a while");
      const drawings = canvases.map((c) => c.drawings);
      await turnTheme(effects === "auto" ? "light" : "dark");
      await frames(4);
      canvases.forEach((c, i) => assert.ok(c.drawings > (drawings[i] as number), `${i === 0 ? "the field" : "the companion"}, ${effects}`));
    }
  });

  it("comes to rest on a picture as fine as the screen, whatever it moved with", async () => {
    const drawn: ProceduralCanvasFrame[] = [];
    let moving = true;
    const canvas = canvasOf(await show(createElement(ProceduralCanvas, { width: 50, height: 50, prefer2D: true, onDrawCanvas2D: (_, frame) => { drawn.push(frame); return moving; } })));
    await frames(24, 40);
    assert.deepEqual([canvas.width, drawn.at(-1)?.quality], [50, "low"]);
    moving = false;
    await frames(2);
    assert.deepEqual([canvas.width, drawn.at(-1)?.quality, drawing()], [100, "high", 0]);
  });

  it("comes to rest on a slow machine whose screen is at 100% too, where every quality has the same pixels", async () => {
    const at = (density: number) => { (window as { devicePixelRatio: number }).devicePixelRatio = density; windowEvents.tell("resize"); };
    at(1);
    try {
      const { canvas, handle } = await field();
      const other = renderScheduler.register({ onFrame() {} });
      await frames(24, 40);
      other.dispose();
      await act(async () => handle.current?.pulse("a", 1));
      assert.deepEqual([renderScheduler.getMetrics().quality, canvas.width, drawing()], ["low", 200, 1]);
      await frames(120, 40);
      assert.deepEqual([canvas.shows, drawing()], ["stage", 0]);
    } finally {
      at(2);
    }
  });

  it("needs more pixels where the page zooms itself, up to the two that a screen has", () => {
    const at = (screen: number, zoom: number) => { (window as { devicePixelRatio: number }).devicePixelRatio = screen; setPageZoom(zoom); return getRenderCapabilities().dpr; };
    try {
      assert.deepEqual([at(1, 1.6), at(1, 0.8), at(2, 1.25), at(2, 0.75)], [1.6, 1, 2, 1.5]);
    } finally {
      at(2, 1);
    }
  });

  it("is told how far the page zooms itself, which the desktop app does not", async () => {
    const screen = window as { devicePixelRatio: number; __TAURI_INTERNALS__?: object };
    root.style["zoom"] = "";
    screen.devicePixelRatio = 1;
    const silent = new Proxy({}, { get: (_, key) => (key === "subscribe" ? () => () => {} : () => new Promise(() => {})) });
    const platform = new Proxy({ now: () => page.now, loadPrefs: () => ({ zoom: 1.5 }), readHash: () => "" } as Record<string, unknown>, { get: (own, key: string) => own[key] ?? (() => () => {}) });
    const density = async () => {
      await show(createElement(AncillaApp, { client: silent as never, platform: platform as never }));
      return getRenderCapabilities().dpr;
    };
    try {
      assert.equal(await density(), 1.5);
      screen.__TAURI_INTERNALS__ = {};
      assert.equal(await density(), 1);
    } finally {
      delete screen.__TAURI_INTERNALS__;
      screen.devicePixelRatio = 2;
      setPageZoom(1);
    }
  });

  it("starts the lattice's wave where something happened, on a zoomed page as well", async () => {
    const host = await show(createElement("div", null, createElement(SubstrateField)));
    const surface = host.children[0] as El;
    const canvas = canvasOf(host);
    // 1.25 times as large on the screen as in its own pixels.
    Object.assign(surface, { offsetWidth: 800, offsetHeight: 600, box: { left: 100, top: 40, width: 1000, height: 750 } });
    const at: number[][] = [];
    Object.defineProperty(canvas.getContext("2d"), "drawImage", { value: (_: unknown, x: number, y: number, w: number, h: number) => at.push([x + w / 2, y + h / 2]) });
    exciteSubstrate({ x: 850, y: 540, tone: "brand", energy: 1 });
    await frames(8);
    const middle = (axis: number) => at.reduce((sum, p) => sum + (p[axis] as number), 0) / at.length;
    assert.ok(at.length > 0 && Math.abs(middle(0) - 600) < 30 && Math.abs(middle(1) - 400) < 30, `a wave around ${middle(0)}, ${middle(1)}`);
  });
});

// ---------------------------------------------------------------- the companion

describe("A companion's picture", () => {
  const avatar = (props: Partial<Parameters<typeof Avatar>[0]> = {}) => show(createElement(Avatar, { spec: VESPER, size: 36, ...props }));
  const solid = (host: El) => canvasOf(host).shows === "stage" && !flat(host);

  it("is its drawing until the stage has painted it, small as it may be", async () => {
    for (const spec of [HALO, VESPER]) {
      await endGpuProcess();
      gpu.compiled = false;
      const host = await avatar({ spec });
      await frames(30, undefined, () => assert.ok(flat(host), "something is shown all the while"));
      gpu.compiled = true;
      await frames(3);
      assert.ok(solid(host));
    }
  });

  it("stays its drawing, and asks for no more frames, where its shader does not link", async () => {
    await endGpuProcess();
    gpu.links = false;
    const warn = mock.method(console, "warn", () => {});
    const host = await avatar({ spec: HALO });
    await frames(3);
    await frames(60);
    assert.deepEqual([flat(host), drawing()], [true, 0]);
    assert.equal(warn.mock.callCount(), 1);
    warn.mock.restore();
  });

  it("comes back by itself after the browser's GPU process has ended", async () => {
    for (const effects of ["auto", "calm"] as const) {
      await prefer(effects);
      const host = await avatar();
      await frames(12);
      assert.ok(solid(host));
      gpu.compiled = false;
      await takeCanvases();
      await frames(12);
      assert.ok(flat(host), "its flat picture stands in");
      gpu.compiled = true;
      await frames(12, undefined, () => assert.ok(flat(host), "until its canvas is back as well"));
      await returnCanvases();
      await frames(12);
      assert.ok(solid(host), effects);
    }
  });

  it("is on its canvas in every frame while the quality changes under it", async () => {
    // It breathes while somebody is there.
    windowEvents.tell("keydown");
    const host = await avatar({ size: 176 });
    await frames(30);
    const canvas = canvasOf(host);
    const widths = new Set<number>();
    const look = () => { widths.add(canvas.width); assert.equal(canvas.shows, "stage"); };
    // Its breath is painted in every second frame, so the change is made to fall on either kind.
    for (let shift = 0; shift < 4; shift += 1) {
      await frames(24 + shift, 24, look);
      await frames(730 + shift, 1000 / 60, look);
    }
    assert.deepEqual([...widths].sort((a, b) => a - b), [176, 238, 352]);
  });

  it("is painted once and left alone when it was asked to hold still, whatever the pointer does", async () => {
    const host = await avatar({ className: "av-calm", look: true });
    await frames(12);
    const canvas = canvasOf(host);
    assert.ok(solid(host));
    const drawings = canvas.drawings;
    for (let i = 0; i < 60; i += 1) {
      await act(async () => windowEvents.tell("pointermove", { clientX: 20 + i, clientY: 20 }));
      await frames(6);
    }
    assert.equal(canvas.drawings, drawings, "and none for its own blinks");
  });

  it("turns on from where it stopped, however long it has rested", () => {
    const sigil = new CompanionBody(new CompanionMind(3, () => 0), () => null, true, () => {});
    const input = { mood: "working" as const, turn: 1, looks: false, breathes: true, voice: 0, mic: 0 };
    let t = 1;
    for (; t < 3_000; t += 16) sigil.step(t, input);
    const before = sigil.step(t, input).spin;
    const after = sigil.step(t + 600_000, input).spin;
    assert.ok(after > before && after - before < 0.2, `turned by ${after - before} rad`);
  });

  it("needs the stage's context and no other, also while its shaders are compiled", async () => {
    gpu.compiled = false;
    await endGpuProcess();
    await avatar({ size: 176 });
    await avatar({ size: 96, spec: HALO });
    await frames(10);
    gpu.compiled = true;
    await frames(10);
    assert.equal(gpu.contexts.filter((c) => !c.lost).length, 1);
  });
});

describe("Shaders on their way", () => {
  it("are waited for only while somebody asks for them", () => {
    gpu.compiled = false;
    const stage = new PhotonStage();
    const target = new El("canvas").getContext("2d") as CanvasRenderingContext2D;
    const ask = () => stage.paint(target, 10, 10, (s) => s.program({ key: "one", fs: "" }) !== null);
    assert.deepEqual([ask(), stage.compiling], [false, true]);
    page.now += 2_000;
    assert.equal(stage.compiling, false, "its surface has gone");
    assert.deepEqual([ask(), stage.compiling], [false, true]);
    gpu.compiled = true;
    assert.deepEqual([ask(), stage.compiling], [true, false]);
  });
});

// ---------------------------------------------------------------- the loop

describe("The pace of the frames", () => {
  const loop = () => {
    const scheduler = new RenderScheduler();
    const told: string[] = [];
    scheduler.subscribeQuality((quality) => told.push(quality));
    /** Once nothing moves, the surface says so in its next frame. */
    const works = { moving: true };
    const surface = scheduler.register({ onFrame() { if (!works.moving) surface.setActive(false); } });
    return { scheduler, told, surface, works };
  };

  it("is held against the display's own where that is a little slower than 60 a second", async () => {
    for (const [perSecond, quality] of [[144, "high"], [60, "high"], [50, "high"], [48, "high"], [30, "low"], [24, "low"]] as const) {
      const { scheduler, surface } = loop();
      const ms = 1000 / perSecond;
      for (let i = 0; i < 20; i += 1) {
        await frames(13, ms);
        // One comes late now and then, and the next one early.
        await frames(1, ms * 1.6);
        await frames(1, ms * 0.4);
      }
      assert.equal(scheduler.getMetrics().quality, quality, `${perSecond} a second`);
      surface.dispose();
      scheduler.dispose();
    }
  });

  it("is learned anew when the window comes to a slower display", async () => {
    const { scheduler } = loop();
    await frames(200, 1000 / 60);
    await frames(300, 20);
    assert.equal(scheduler.getMetrics().quality, "high");
    scheduler.dispose();
  });

  it("is judged anew after each rest: a few late frames at a time are no slow machine", async () => {
    const { scheduler, surface } = loop();
    for (let burst = 0; burst < 10; burst += 1) {
      surface.setActive(false);
      await rest(500);
      surface.setActive(true);
      await frames(1, 4);
      await frames(6, 40);
    }
    assert.equal(scheduler.getMetrics().quality, "high");
    scheduler.dispose();
  });

  it("still tells a machine that has fallen behind on such a display", async () => {
    const { scheduler } = loop();
    await frames(120, 20);
    await frames(12, 40);
    assert.equal(scheduler.getMetrics().quality, "medium");
    await frames(70, 20);
    assert.equal(scheduler.getMetrics().quality, "high", "and one that has caught up");
    scheduler.dispose();
  });

  it("is tried again ever less often where the machine cannot keep up, until it has held for a while", async () => {
    const { scheduler, told } = loop();
    /** Every frame at full quality comes late, and none at less, until the machine has caught up. */
    const work = async (seconds: number, busy: boolean) => {
      for (let ms = 0; ms < seconds * 1000; ) {
        const step = busy && told.at(-1) === "high" ? 24 : 1000 / 60;
        await frames(1, step);
        ms += step;
      }
    };
    await work(60, true);
    const tries = told.length;
    assert.ok(tries > 4 && tries < 16, `${tries} changes in the first minute`);
    await work(60, true);
    assert.ok(told.length - tries <= 4, "and hardly any in the next");
    await work(75, false);
    assert.equal(told.at(-1), "high", "it still comes back");
    const before = told.length;
    await frames(12, 24);
    await frames(70);
    assert.deepEqual(told.slice(before), ["medium", "high"], "and is soon tried again now that it has held");
    scheduler.dispose();
  });

  it("holds everything still where even the lowest quality only stutters, and is tried again, each time later", async () => {
    const { scheduler, surface } = loop();
    const held: boolean[] = [];
    // The page takes the motion away, as the Calm setting does.
    scheduler.subscribeStill((still) => { held.push(still); surface.setActive(!still); });
    await frames(300, 40);
    assert.deepEqual(held, [false], "slow, but it moves");
    await frames(20, 60);
    assert.deepEqual(held, [false, true]);
    await rest(29_000);
    assert.equal(held.length, 2);
    await rest(1_000);
    assert.deepEqual(held.slice(2), [false]);
    await frames(6, 300);
    assert.deepEqual(held.slice(2), [false, true], "the longer a frame takes, the fewer it needs");
    await rest(59_000);
    assert.equal(held.length, 4, "it waits a minute the second time");
    await rest(1_000);
    assert.equal(held.at(-1), false);
    await frames(800);
    await frames(12, 300);
    assert.equal(held.at(-1), true);
    await rest(30_000);
    assert.equal(held.at(-1), false, "and half a minute again after it had kept up");
    scheduler.dispose();
  });

  it("is looked at now and then while nothing draws, for the stylesheet moves things too", async () => {
    const { scheduler, surface } = loop();
    const held: boolean[] = [];
    scheduler.subscribeStill((still) => held.push(still));
    surface.setActive(false);
    await rest(60_000);
    const looked = scheduler.getMetrics().totalFrames;
    assert.ok(looked >= 4 * 7 && looked <= 5 * 8, `${looked} frames in a minute`);
    // Something begins to move that is too much for this machine.
    await frames(100, 200);
    assert.deepEqual(held, [false, true]);
    scheduler.dispose();
  });

  it("takes back at once what it gave on trust where the stylesheet's motion is too much with it, and waits longer each time", async () => {
    const { scheduler, surface, told } = loop();
    await frames(24, 40);
    surface.setActive(false);
    let above = 0;
    // Nothing draws. Above the lowest quality a pulse in the stylesheet makes every frame late.
    for (let ms = 0; ms < 600_000; ) {
      const low = told.at(-1) === "low";
      const step = page.frames.size === 0 ? 500 : low ? 1000 / 60 : 37;
      await frames(1, step);
      ms += step;
      if (!low) above += step;
    }
    assert.ok(told.length <= 3 + 2 * 5, `${told.length} changes in ten minutes`);
    assert.ok(above < 20_000, `${Math.round(above / 1000)} s of them above what the machine can take`);
    assert.ok(scheduler.sinceLowest < 5_000, "and it is known that the quality was at its lowest just now");
    scheduler.dispose();
  });

  it("gives quality back while nothing is drawn, a level for every half minute, and counts anew after a frame", async () => {
    const { scheduler, surface, told, works } = loop();
    await frames(24, 40);
    surface.setActive(false);
    await rest(29_000);
    surface.setActive(true);
    await frames(1);
    surface.setActive(false);
    await rest(29_000);
    assert.deepEqual(told, ["high", "medium", "low"]);
    await rest(1_000);
    assert.deepEqual(told.slice(3), ["medium"]);
    await rest(30_000);
    assert.deepEqual(told.slice(3), ["medium", "high"]);
    await rest(90_000);
    assert.equal(told.length, 5);
    surface.setActive(true);
    await frames(12, 40);
    works.moving = false;
    await frames(1, 40);
    await rest(59_000);
    assert.deepEqual(told.slice(5), ["medium"], "what was given back did not last, so it takes twice as long now");
    await rest(1_000);
    assert.deepEqual(told.slice(5), ["medium", "high"], "and it comes when the surface itself said that it is done");
    assert.equal(Math.round(scheduler.sinceLowest / 1000), 181, "since it left the lowest quality");
    assert.equal(new RenderScheduler().sinceLowest, Infinity);
    scheduler.dispose();
  });
});

// ---------------------------------------------------------------- making room for a local model

describe("A local model at work", () => {
  const status = (over: object = {}) => ({ enabled: true, hardware: { gpus: [] }, models: [], instances: [{ status: "ready", activeRequests: 0 }], answering: false, queueDepth: 0, ...over });
  const start = async (answer: () => Promise<unknown>) => {
    const heard = new Set<(event: unknown) => void>();
    const asked: string[] = [];
    const counted = (name: string, reply: unknown) => async () => { asked.push(name); return reply; };
    const client = {
      subscribe: (hear: (event: unknown) => void) => { heard.add(hear); return () => heard.delete(hear); },
      probeEnvironment: async () => ({ platform: "linux", museFound: true, musePath: "/muse", version: "1", persistent: true }),
      listProjects: async () => [], listSessions: async () => [], discover: async () => {}, listAccounts: async () => ({ accounts: [] }),
      listModels: counted("models", []), listProviders: counted("providers", { providers: [], accounts: [] }), listOrchestratorModels: counted("catalog", { models: [] }),
      getLocalRuntimeStatus: () => { asked.push("status"); return answer(); },
    };
    const platform = new Proxy({ now: () => page.now, schedule: (run: () => void, ms: number) => setTimeout(run, ms), cancel: clearTimeout, readHash: () => "", onHashChange: () => () => {}, focused: () => true } as Record<string, unknown>, { get: (own, key: string) => own[key] ?? (() => undefined) });
    const controller = new AncillaController(client as never, platform as never);
    controller.start();
    const settled = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
    await settled();
    return { controller, asked, settled, tell: (event: object) => { for (const hear of heard) hear(event); }, busy: () => localInferenceBusy(controller.store.get()) };
  };

  it("counts from its first request to the end of the work, through the pauses in it", () => {
    const base = initialState(defaultPrefs("2026-12-18T00:00:00.000Z"));
    const busy = (over: object) => localInferenceBusy({ ...base, localRuntime: status(over) as never });
    assert.equal(busy({ answering: true }), true, "between two requests");
    assert.equal(busy({ instances: [{ status: "ready", activeRequests: 1 }] }), false, "a token count is not an answer");
    assert.equal(busy({ answering: undefined, instances: [{ status: "ready", activeRequests: 1 }] }), true, "a server that only counts requests");
    assert.equal(busy({ queueDepth: 1 }), true);
  });

  it("is known to a page that opens in the middle of it, and one without a local runtime starts all the same", async () => {
    const late = await start(async () => status({ answering: true }));
    assert.equal(late.busy(), true);
    late.controller.dispose();
    const none = await start(async () => { throw new Error("no local runtime here"); });
    assert.deepEqual([none.controller.store.get().boot, none.controller.store.get().toasts.length, none.busy()], ["ready", 0, false]);
    none.controller.dispose();
  });

  it("is heard of without anything being fetched again, and a status asked for before that does not undo it", async () => {
    let reply: (value: unknown) => void = () => {};
    const { controller, asked, settled, tell, busy } = await start(() => new Promise((resolve) => { reply = resolve; }));
    asked.length = 0;
    const revision = controller.store.get().localRuntimeRev;
    tell({ type: "local-runtime-changed", status: status({ answering: true }), fleetInvalidated: false });
    reply(status());
    await settled();
    assert.equal(busy(), true);
    tell({ type: "local-runtime-changed", status: status(), fleetInvalidated: false });
    await settled();
    assert.deepEqual([busy(), asked, controller.store.get().localRuntimeRev], [false, [], revision]);
    controller.dispose();
  });

  it("is asked about again when the connection was lost, for the server may have started anew", async () => {
    const { controller, asked, settled, tell } = await start(async () => status());
    asked.length = 0;
    tell({ type: "connection", state: "lost" });
    tell({ type: "hello" });
    await settled();
    assert.ok(asked.includes("status"));
    controller.dispose();
  });
});

// The last one, because the stage does not ask again for a context that it was refused.
describe("A page that may not use the GPU any more", () => {
  it("shows the flat pictures again and rests", async () => {
    const small = await show(createElement(Avatar, { spec: VESPER, size: 36 }));
    const sigil = await show(createElement(Avatar, { spec: HALO, size: 36 }));
    await frames(12);
    assert.deepEqual([flat(small), flat(sigil)], [false, false]);
    // The canvases keep what they have this time: what is on them has to go when the flat pictures come.
    gpu.refused = true;
    await act(async () => { loseContexts(); windowEvents.tell("keydown"); });
    await frames(12);
    assert.deepEqual([flat(small), flat(sigil), canvasOf(small).shows, canvasOf(sigil).shows], [true, true, "nothing", "nothing"]);
    // Nobody touches anything for a while.
    await rest(60_000);
    await frames(60);
    assert.equal(drawing(), 0);
  });
});
